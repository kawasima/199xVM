use std::rc::Rc;

use crate::heap::{JRef, JValue};

use super::bytecode::HandlerSearch;
use super::frame::*;
use super::method::Method;
use super::Vm;

// ---------------------------------------------------------------------------
// Data types
// ---------------------------------------------------------------------------

/// All data needed to execute or resume a method frame.
pub(crate) struct FrameInfo {
    /// The bytecode method this frame runs.
    pub method: Rc<Method>,
    pub frame: Frame,
    /// Whether to push the return value onto the caller's operand stack.
    pub push_return: bool,
    /// For lambda SAM frames: (sam_descriptor, impl_descriptor) for return-type boxing.
    /// When present, the return value will be adapted (e.g., int → Integer) before
    /// being pushed onto the caller's stack.
    pub return_adapt: Option<(String, String)>,
    /// For ACC_SYNCHRONIZED methods: the monitor object to release on method exit.
    /// Instance methods use `this`, static methods use the class object.
    pub synchronized_monitor: Option<JRef>,
}

// ---------------------------------------------------------------------------
// Trampoline loop
// ---------------------------------------------------------------------------

impl Vm {
    /// Run an explicit call stack using a trampoline loop.
    /// Returns the final return value of the bottom-most frame.
    pub(crate) fn run_trampoline(
        &mut self,
        call_stack: &mut Vec<FrameInfo>,
    ) -> Result<JValue, String> {
        loop {
            if call_stack.is_empty() {
                return Ok(JValue::Void);
            }

            let fi = call_stack.last_mut().unwrap();
            let method = Rc::clone(&fi.method);
            let code = &method.code.as_ref().expect("frame runs bytecode").bytes;
            let Some(&opcode) = code.get(fi.frame.pc) else {
                // Fell off the end of the method body: invalid bytecode or an
                // interpreter bug, so surface it as an error.
                return Err(format!("Execution fell off the end of method {}", method.signature()));
            };
            let opcode_pc = fi.frame.pc;
            fi.frame.pc += 1;

            let result = self.execute_opcode(&mut fi.frame, &method, opcode);

            match result {
                Ok(Some(ret)) => {
                    // Method returned a value — pop frame.
                    let popped = call_stack.pop().unwrap();
                    self.release_synchronized_monitor(&popped)?;
                    let ret = self.adapt_return_if_needed(&popped, ret)?;
                    if call_stack.is_empty() {
                        return Ok(ret);
                    }
                    if popped.push_return && !matches!(ret, JValue::Void) {
                        call_stack.last_mut().unwrap().frame.stack.push(ret);
                    }
                }
                Ok(None) => {
                    // Check if a new frame was posted by an invoke opcode.
                    if let Some(new_fi) = self.pending_frame_mut().take() {
                        call_stack.push(new_fi);
                    }
                }
                Err(err_msg) => {
                    match self.unwind_exception(call_stack, opcode_pc, &err_msg) {
                        Ok(()) => {} // handler found
                        Err(e) => return Err(e),
                    }
                }
            }
        }
    }

    /// Execute up to `max_steps` instructions on the given call stack.
    /// Returns:
    ///  - `Ok(Some(val))` if the call stack completed (all frames returned).
    ///  - `Ok(None)` if the step limit was reached (thread should yield).
    ///  - `Err(msg)` if an unhandled exception occurred.
    pub(crate) fn run_trampoline_steps(
        &mut self,
        call_stack: &mut Vec<FrameInfo>,
        max_steps: usize,
    ) -> Result<Option<JValue>, String> {
        use super::ThreadState;

        let mut steps = 0;
        loop {
            if call_stack.is_empty() {
                return Ok(Some(JValue::Void));
            }
            if steps >= max_steps {
                return Ok(None); // yield — time slice exhausted
            }
            // If the current thread was blocked (e.g., by join() or sleep()),
            // yield immediately so the scheduler can switch threads.
            if self.scheduler.current_thread().state != ThreadState::Runnable {
                return Ok(None);
            }

            let fi = call_stack.last_mut().unwrap();
            let method = Rc::clone(&fi.method);
            let code = &method.code.as_ref().expect("frame runs bytecode").bytes;
            let Some(&opcode) = code.get(fi.frame.pc) else {
                // Fell off the end of the method body: invalid bytecode or an
                // interpreter bug, so surface it as an error.
                return Err(format!("Execution fell off the end of method {}", method.signature()));
            };
            let opcode_pc = fi.frame.pc;
            fi.frame.pc += 1;
            steps += 1;

            let result = self.execute_opcode(&mut fi.frame, &method, opcode);

            match result {
                Ok(Some(ret)) => {
                    let popped = call_stack.pop().unwrap();
                    self.release_synchronized_monitor(&popped)?;
                    let ret = self.adapt_return_if_needed(&popped, ret)?;
                    if call_stack.is_empty() {
                        return Ok(Some(ret));
                    }
                    if popped.push_return && !matches!(ret, JValue::Void) {
                        call_stack.last_mut().unwrap().frame.stack.push(ret);
                    }
                }
                Ok(None) => {
                    if let Some(new_fi) = self.pending_frame_mut().take() {
                        call_stack.push(new_fi);
                    }
                }
                Err(err_msg) => {
                    match self.unwind_exception(call_stack, opcode_pc, &err_msg) {
                        Ok(()) => {}
                        Err(e) => return Err(e),
                    }
                }
            }
        }
    }

    /// Give the current thread its turn: a time slice, if it can run. Returns
    /// `Some` when the thread terminated in that turn, with the value its
    /// bottom frame returned or the exception that ended it.
    pub(crate) fn take_turn(&mut self) -> Option<Result<JValue, String>> {
        use super::{ThreadState, TIME_SLICE};

        if self.scheduler.current_thread().state != ThreadState::Runnable {
            return None;
        }
        let mut call_stack = std::mem::take(&mut self.scheduler.current_thread_mut().call_stack);
        let result = self.run_trampoline_steps(&mut call_stack, TIME_SLICE);
        let thread = self.scheduler.current_thread_mut();
        thread.call_stack = call_stack;
        match result {
            Ok(None) => {
                // The slice ran out, or the thread yielded or slept: it can run
                // again once the other threads have had their turn.
                if matches!(thread.state, ThreadState::Yielded | ThreadState::Sleeping) {
                    thread.state = ThreadState::Runnable;
                }
                None
            }
            Ok(Some(value)) => {
                thread.state = ThreadState::Terminated;
                Some(Ok(value))
            }
            Err(e) => {
                thread.state = ThreadState::Terminated;
                Some(Err(e))
            }
        }
    }

    /// Run all green threads to completion using cooperative scheduling.
    /// The main thread (id=0) call_stack must already be populated.
    /// Returns the final return value from the main thread.
    pub(crate) fn run_all_threads(&mut self) -> Result<JValue, String> {
        let mut iter_count = 0usize;
        loop {
            iter_count += 1;
            if iter_count > 500_000 {
                return Err(format!("Scheduler timeout: {} iterations, {}", iter_count, self.scheduler.alive_thread_summary()));
            }
            let current_id = self.scheduler.current_thread().id;
            if let Some(end) = self.take_turn() {
                if current_id == 0 {
                    let value = end?;
                    // Main thread finished: run the remaining threads, then
                    // return to the main thread's context so that later VM
                    // calls (pending_exception, Thread.currentThread,
                    // monitors) see it.
                    self.drain_non_main_threads()?;
                    self.scheduler.reset_to_main();
                    return Ok(value);
                }
            }
            self.scheduler.wake_joiners();
            if !self.scheduler.advance() {
                if self.scheduler.all_terminated() {
                    return Ok(JValue::Void);
                }
                if self.scheduler.runnable_count() == 0 {
                    return Err("Deadlock: no runnable threads".to_owned());
                }
            }
        }
    }

    /// After the main thread finishes, run remaining non-daemon threads
    /// to completion (or timeout).
    fn drain_non_main_threads(&mut self) -> Result<(), String> {
        // Simple bound to prevent infinite drain.
        let max_iterations = 100_000;
        let mut iterations = 0;
        while !self.scheduler.only_main_alive() && iterations < max_iterations {
            iterations += 1;
            self.scheduler.wake_joiners();
            if !self.scheduler.advance() {
                break;
            }
            self.take_turn();
        }
        if !self.scheduler.only_main_alive() {
            let summary = self.scheduler.alive_thread_summary();
            if self.scheduler.runnable_count() == 0 {
                return Err(format!("Thread drain deadlock: all remaining threads blocked [{}]", summary));
            }
            return Err(format!("Thread drain timeout after {} iterations: [{}]", max_iterations, summary));
        }
        Ok(())
    }

    /// Search for an exception handler up the call stack.
    fn unwind_exception(
        &mut self,
        call_stack: &mut Vec<FrameInfo>,
        initial_opcode_pc: usize,
        err_msg: &str,
    ) -> Result<(), String> {
        let mut err_msg = err_msg.to_owned();
        let mut first = true;
        let mut trace = String::new();
        while let Some(fi) = call_stack.last_mut() {
            let mut pc = if first { initial_opcode_pc } else { fi.frame.pc.saturating_sub(1) };
            first = false;

            let method = Rc::clone(&fi.method);
            loop {
                match self.find_exception_handler(&method, pc, &err_msg) {
                    HandlerSearch::Found(handler_pc, exc_obj) => {
                        fi.frame.stack.clear();
                        fi.frame.stack.push(exc_obj);
                        fi.frame.pc = handler_pc;
                        return Ok(());
                    }
                    HandlerSearch::NotFound => break,
                    HandlerSearch::Replaced { err, pc: from } => {
                        err_msg = err;
                        pc = from;
                    }
                }
            }
            if trace.is_empty() {
                trace.push_str(&err_msg);
            }
            trace.push_str("\n  at ");
            trace.push_str(&method.signature());
            let popped = call_stack.pop().unwrap();
            self.release_synchronized_monitor(&popped)?;
        }
        Err(if trace.is_empty() { err_msg } else { trace })
    }

    /// Release the synchronized monitor when a frame is popped (normal return or exception unwind).
    fn release_synchronized_monitor(&mut self, fi: &FrameInfo) -> Result<(), String> {
        if let Some(ref monitor) = fi.synchronized_monitor {
            self.monitor_exit(monitor)?;
        }
        Ok(())
    }

    /// Convert what the popped frame returned to its call site's return type,
    /// when the frame runs a method other than the one the call site named.
    fn adapt_return_if_needed(&mut self, popped: &FrameInfo, ret: JValue) -> Result<JValue, String> {
        match &popped.return_adapt {
            Some((call_site, callee)) => self.adapt_return(call_site, callee, ret),
            None => Ok(ret),
        }
    }

}

