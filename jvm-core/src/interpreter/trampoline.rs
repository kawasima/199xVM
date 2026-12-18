use std::rc::Rc;

use crate::class_file::ConstantPoolEntry;
use crate::heap::{JObject, JRef, JValue};

use super::frame::*;
use super::method::{Invoked, Method};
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
    /// Pending concat recipe state (for StringConcatFactory toString() calls).
    pub concat_state: Option<ConcatState>,
    /// For lambda SAM frames: (sam_descriptor, impl_descriptor) for return-type boxing.
    /// When present, the return value will be adapted (e.g., int → Integer) before
    /// being pushed onto the caller's stack.
    pub lambda_return_adapt: Option<(String, String)>,
    /// For ACC_SYNCHRONIZED methods: the monitor object to release on method exit.
    /// Instance methods use `this`, static methods use the class object.
    pub synchronized_monitor: Option<JRef>,
}

/// Saved state for a StringConcatFactory recipe interrupted by toString().
///
/// Currently `concat_state` is never set to `Some` because `dispatch_invokedynamic`
/// still uses the recursive path. This will be wired up when invokedynamic is
/// migrated to the trampoline (Phase 2+), at which point concat recipes that call
/// `toString()` on non-String objects will use this state machine to yield and
/// resume after the toString() frame completes.
#[allow(dead_code)]
pub(crate) struct ConcatState {
    pub recipe_chars: Vec<char>,
    pub args: Vec<JValue>,
    pub arg_types: Vec<char>,
    pub result: String,
    pub char_idx: usize,
    pub arg_idx: usize,
    pub const_idx: usize,
    pub bootstrap_arguments: Vec<u16>,
    pub cp: Rc<Vec<ConstantPoolEntry>>,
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
                    let ret = self.adapt_lambda_return_if_needed(&popped, ret)?;
                    if call_stack.is_empty() {
                        return Ok(ret);
                    }
                    let caller = call_stack.last_mut().unwrap();
                    if popped.push_return && !matches!(ret, JValue::Void) {
                        if caller.concat_state.is_some() {
                            // Return from toString() during concat.
                            feed_concat_return(caller, &ret);
                            self.try_resume_concat(call_stack)?;
                        } else {
                            caller.frame.stack.push(ret);
                        }
                    } else if caller.concat_state.is_some() {
                        self.try_resume_concat(call_stack)?;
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
                    let ret = self.adapt_lambda_return_if_needed(&popped, ret)?;
                    if call_stack.is_empty() {
                        return Ok(Some(ret));
                    }
                    let caller = call_stack.last_mut().unwrap();
                    if popped.push_return && !matches!(ret, JValue::Void) {
                        if caller.concat_state.is_some() {
                            feed_concat_return(caller, &ret);
                            self.try_resume_concat(call_stack)?;
                        } else {
                            caller.frame.stack.push(ret);
                        }
                    } else if caller.concat_state.is_some() {
                        self.try_resume_concat(call_stack)?;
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

    /// Run all green threads to completion using cooperative scheduling.
    /// The main thread (id=0) call_stack must already be populated.
    /// Returns the final return value from the main thread.
    pub(crate) fn run_all_threads(&mut self) -> Result<JValue, String> {
        use super::ThreadState;
        use super::TIME_SLICE;

        let mut iter_count = 0usize;
        loop {
            iter_count += 1;
            let current_id = self.scheduler.current_thread().id;
            let state = self.scheduler.current_thread().state;

            if iter_count > 500_000 {
                return Err(format!("Scheduler timeout: {} iterations, {}", iter_count, self.scheduler.alive_thread_summary()));
            }

            match state {
                ThreadState::Runnable => {
                    // Take the call_stack out of ThreadContext for borrowing.
                    let mut call_stack = std::mem::take(
                        &mut self.scheduler.current_thread_mut().call_stack
                    );

                    let result = self.run_trampoline_steps(&mut call_stack, TIME_SLICE);

                    // Put the call_stack back.
                    self.scheduler.current_thread_mut().call_stack = call_stack;

                    match result {
                        Ok(Some(val)) => {
                            // Thread completed.
                            self.scheduler.current_thread_mut().state = ThreadState::Terminated;
                            if current_id == 0 {
                                // Main thread finished — drain remaining threads
                                // then return the result.
                                self.drain_non_main_threads()?;
                                // Restore current thread to main so that
                                // subsequent VM calls (pending_exception,
                                // Thread.currentThread, monitors) see the
                                // correct context.
                                self.scheduler.reset_to_main();
                                return Ok(val);
                            }
                        }
                        Ok(None) => {
                            // Time slice exhausted or voluntary yield/sleep.
                            // Normalize Yielded/Sleeping back to Runnable so
                            // this thread can be scheduled again after other
                            // threads get a turn.
                            let thread = self.scheduler.current_thread_mut();
                            match thread.state {
                                ThreadState::Yielded | ThreadState::Sleeping => {
                                    thread.state = ThreadState::Runnable;
                                }
                                _ => {}
                            }
                        }
                        Err(e) => {
                            // Unhandled exception — terminate thread.
                            self.scheduler.current_thread_mut().state = ThreadState::Terminated;
                            if current_id == 0 {
                                return Err(e);
                            }
                            // Non-main thread terminated with unhandled exception — silently ignore.
                            // (In a real JVM this would invoke UncaughtExceptionHandler.)
                        }
                    }
                }
                ThreadState::Terminated => {
                    // Skip terminated threads.
                }
                ThreadState::Yielded | ThreadState::Sleeping => {
                    // Voluntary yield — set back to Runnable so this thread
                    // can be scheduled again after other threads get a turn.
                    self.scheduler.current_thread_mut().state = ThreadState::Runnable;
                }
                ThreadState::Joining(_)
                | ThreadState::WaitingOnMonitor(_) | ThreadState::WaitingOnCondition(_) => {
                    // Blocked — skip to next thread.
                }
            }

            // Wake joiners/sleeping threads before trying to advance.
            self.scheduler.wake_joiners();

            // Advance to next runnable thread.
            if !self.scheduler.advance() {
                // No runnable threads — check for deadlock or all terminated.
                if self.scheduler.all_terminated() {
                    return Ok(JValue::Void);
                }
                // Check if only blocked threads remain (potential deadlock).
                if self.scheduler.runnable_count() == 0 {
                    return Err("Deadlock: no runnable threads".to_owned());
                }
            }
        }
    }

    /// After the main thread finishes, run remaining non-daemon threads
    /// to completion (or timeout).
    fn drain_non_main_threads(&mut self) -> Result<(), String> {
        use super::ThreadState;
        use super::TIME_SLICE;

        // Simple bound to prevent infinite drain.
        let max_iterations = 100_000;
        let mut iterations = 0;

        while !self.scheduler.only_main_alive() && iterations < max_iterations {
            iterations += 1;
            self.scheduler.wake_joiners();

            if !self.scheduler.advance() {
                break;
            }

            let state = self.scheduler.current_thread().state;
            match state {
                ThreadState::Yielded | ThreadState::Sleeping => {
                    self.scheduler.current_thread_mut().state = ThreadState::Runnable;
                }
                ThreadState::Runnable => {}
                _ => continue,
            }

            let mut call_stack = std::mem::take(
                &mut self.scheduler.current_thread_mut().call_stack
            );
            let result = self.run_trampoline_steps(&mut call_stack, TIME_SLICE);
            self.scheduler.current_thread_mut().call_stack = call_stack;

            match result {
                Ok(Some(_)) | Err(_) => {
                    self.scheduler.current_thread_mut().state = ThreadState::Terminated;
                }
                Ok(None) => {}
            }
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
        let mut first = true;
        let mut trace = String::new();
        while let Some(fi) = call_stack.last_mut() {
            fi.concat_state = None;
            let pc = if first { initial_opcode_pc } else { fi.frame.pc.saturating_sub(1) };
            first = false;

            let method = Rc::clone(&fi.method);
            let exception_table = &method.code.as_ref().expect("frame runs bytecode").exception_table;
            if let Some((handler_pc, exc_obj)) = self.find_exception_handler(
                &fi.frame, exception_table, &method.cp, pc, err_msg,
            ) {
                fi.frame.stack.clear();
                fi.frame.stack.push(exc_obj);
                fi.frame.pc = handler_pc;
                return Ok(());
            }
            if trace.is_empty() {
                trace.push_str(err_msg);
            }
            trace.push_str("\n  at ");
            trace.push_str(&method.signature());
            let popped = call_stack.pop().unwrap();
            self.release_synchronized_monitor(&popped)?;
        }
        Err(if trace.is_empty() { err_msg.to_owned() } else { trace })
    }

    /// Release the synchronized monitor when a frame is popped (normal return or exception unwind).
    fn release_synchronized_monitor(&mut self, fi: &FrameInfo) -> Result<(), String> {
        if let Some(ref monitor) = fi.synchronized_monitor {
            self.monitor_exit(monitor)?;
        }
        Ok(())
    }

    /// Apply lambda return-type adaptation (boxing) if the popped frame was a
    /// lambda SAM frame with mismatched return types.
    fn adapt_lambda_return_if_needed(
        &mut self,
        popped: &FrameInfo,
        ret: JValue,
    ) -> Result<JValue, String> {
        let Some((ref sam_desc, ref impl_desc)) = popped.lambda_return_adapt else {
            return Ok(ret);
        };
        // Delegate to the same adaptation logic used by invoke_virtual's SAM path.
        self.adapt_lambda_return(sam_desc, impl_desc, ret)
    }

    /// Continue a StringConcatFactory recipe. May push new frames for toString().
    fn try_resume_concat(
        &mut self,
        call_stack: &mut Vec<FrameInfo>,
    ) -> Result<(), String> {
        loop {
            // Check if there's a concat state to process.
            {
                let fi = call_stack.last().unwrap();
                if fi.concat_state.is_none() {
                    return Ok(());
                }
            }

            // Process one character at a time, breaking out when we need to yield.
            enum Action {
                Continue,
                NativeToString(JRef, String),
                Finished(String),
            }

            let action = {
                let fi = call_stack.last_mut().unwrap();
                let cs = fi.concat_state.as_mut().unwrap();

                if cs.char_idx >= cs.recipe_chars.len() {
                    // Recipe finished.
                    Action::Finished(std::mem::take(&mut cs.result))
                } else {
                    let ch = cs.recipe_chars[cs.char_idx];
                    cs.char_idx += 1;

                    if ch == '\x01' {
                        let mut need_tostring: Option<(JRef, String)> = None;
                        if let Some(a) = cs.args.get(cs.arg_idx) {
                            let is_bool = cs.arg_types.get(cs.arg_idx) == Some(&'Z');
                            match a {
                                JValue::Int(v) if is_bool => cs.result.push_str(if *v != 0 { "true" } else { "false" }),
                                JValue::Int(v) => cs.result.push_str(&v.to_string()),
                                JValue::Long(v) => cs.result.push_str(&v.to_string()),
                                JValue::Float(v) => cs.result.push_str(&v.to_string()),
                                JValue::Double(v) => cs.result.push_str(&v.to_string()),
                                JValue::Ref(Some(r)) => {
                                    if let Some(s) = r.borrow().java_string_to_string_lossy() {
                                        cs.result.push_str(&s);
                                    } else {
                                        need_tostring = Some((r.clone(), r.borrow().class_name.clone()));
                                    }
                                }
                                JValue::Ref(None) => cs.result.push_str("null"),
                                _ => {}
                            }
                        }
                        cs.arg_idx += 1;
                        if let Some((r, cn)) = need_tostring {
                            Action::NativeToString(r, cn)
                        } else {
                            Action::Continue
                        }
                    } else if ch == '\x02' {
                        expand_concat_const(cs);
                        cs.const_idx += 1;
                        Action::Continue
                    } else {
                        cs.result.push(ch);
                        Action::Continue
                    }
                }
            }; // borrows dropped here

            match action {
                Action::Continue => continue,
                Action::NativeToString(r, cn) => {
                    let s = match self.invoke_by_name(r, &cn, "toString", "()Ljava/lang/String;", vec![], true)? {
                        Invoked::Frame(frame_info) => {
                            call_stack.push(frame_info);
                            return Ok(());
                        }
                        Invoked::Returned(JValue::Ref(Some(sr))) => {
                            sr.borrow().java_string_to_string_lossy().unwrap_or_default()
                        }
                        Invoked::Returned(_) => cn.clone(),
                    };
                    let fi = call_stack.last_mut().unwrap();
                    let cs = fi.concat_state.as_mut().unwrap();
                    cs.result.push_str(&s);
                }
                Action::Finished(result_str) => {
                    let fi = call_stack.last_mut().unwrap();
                    fi.concat_state = None;
                    fi.frame.stack.push(JValue::Ref(Some(JObject::new_string(result_str))));
                    return Ok(());
                }
            }
        }
    }

}

fn feed_concat_return(fi: &mut FrameInfo, ret: &JValue) {
    if let Some(ref mut cs) = fi.concat_state {
        if let JValue::Ref(Some(sr)) = ret {
            if let Some(s) = sr.borrow().java_string_to_string_lossy() {
                cs.result.push_str(&s);
            }
        }
    }
}

fn expand_concat_const(cs: &mut ConcatState) {
    use crate::class_file::ConstantPoolEntry;
    let ba_idx = 1 + cs.const_idx;
    if let Some(&cp_idx) = cs.bootstrap_arguments.get(ba_idx) {
        match cs.cp.get(cp_idx as usize) {
            Some(ConstantPoolEntry::String { string_index }) => {
                if let Some(ConstantPoolEntry::Utf8(s)) = cs.cp.get(*string_index as usize) {
                    cs.result.push_str(s);
                }
            }
            Some(ConstantPoolEntry::Integer(v)) => cs.result.push_str(&v.to_string()),
            Some(ConstantPoolEntry::Long(v)) => cs.result.push_str(&v.to_string()),
            Some(ConstantPoolEntry::Float(v)) => {
                if v.is_infinite() {
                    cs.result.push_str(if *v > 0.0 { "Infinity" } else { "-Infinity" });
                } else if v.is_nan() {
                    cs.result.push_str("NaN");
                } else {
                    cs.result.push_str(&v.to_string());
                }
            }
            Some(ConstantPoolEntry::Double(v)) => {
                if v.is_infinite() {
                    cs.result.push_str(if *v > 0.0 { "Infinity" } else { "-Infinity" });
                } else if v.is_nan() {
                    cs.result.push_str("NaN");
                } else {
                    cs.result.push_str(&v.to_string());
                }
            }
            Some(ConstantPoolEntry::Utf8(s)) => cs.result.push_str(s),
            Some(ConstantPoolEntry::Class { name_index }) => {
                if let Some(ConstantPoolEntry::Utf8(s)) = cs.cp.get(*name_index as usize) {
                    cs.result.push_str(s);
                }
            }
            _ => {}
        }
    }
}
