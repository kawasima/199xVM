# ============================================================
# 199xVM — Central build system
# ============================================================

# --- Versioned JAR filenames (update here when versions change) ---
RAOH_JAR             := raoh-0.9.0.jar
RAOH_JSON_JAR        := raoh-json-0.9.0.jar
NOTATION_199X_JAR    := notation-199x-0.2.0.jar
JACKSON_ANN_JAR      := jackson-annotations-3.0-rc5.jar
JACKSON_CORE_JAR     := jackson-core-3.1.0.jar
JACKSON_DATABIND_JAR := jackson-databind-3.1.0.jar
CLOJURE_JAR          := clojure-1.12.0.jar
CLOJURE_SPEC_JAR     := spec.alpha-0.5.238.jar
CLOJURE_CORE_SPEC_JAR := core.specs.alpha-0.4.74.jar

JAR_NAMES := $(RAOH_JAR) $(RAOH_JSON_JAR) $(NOTATION_199X_JAR) $(JACKSON_ANN_JAR) \
             $(JACKSON_CORE_JAR) $(JACKSON_DATABIND_JAR)
CLOJURE_JAR_NAMES := $(CLOJURE_JAR) $(CLOJURE_SPEC_JAR) $(CLOJURE_CORE_SPEC_JAR)
ALL_JAR_NAMES := $(JAR_NAMES) $(CLOJURE_JAR_NAMES)

WEB_JARS := $(addprefix web/,$(ALL_JAR_NAMES))

.PHONY: all dev-jars shim test-bundle javac wasm test inference-diff launcher-test \
        dist deploy docker-playground dist-docker clean \
        clj-smoke-bundle clj-smoke-test clj-upstream-test clj-upstream-coverage \
        clj-smoke-bundle-docker clj-smoke-test-docker clj-upstream-test-docker clj-upstream-coverage-docker

# ============================================================
# all — build everything needed for local development
# ============================================================
all: dev-jars shim javac wasm

# ============================================================
# dev-jars — download versioned JARs to web/ via Maven
# ============================================================
web/$(RAOH_JAR):
	mvn dependency:copy \
	  -Dartifact=net.unit8.raoh:raoh:0.9.0 \
	  -DoutputDirectory=web \
	  -Dmdep.stripVersion=false

web/$(RAOH_JSON_JAR):
	mvn dependency:copy \
	  -Dartifact=net.unit8.raoh:raoh-json:0.9.0 \
	  -DoutputDirectory=web \
	  -Dmdep.stripVersion=false

web/$(NOTATION_199X_JAR):
	mvn dependency:copy \
	  -Dartifact=net.unit8.199x:notation-199x:0.2.0 \
	  -DoutputDirectory=web \
	  -Dmdep.stripVersion=false

web/$(JACKSON_ANN_JAR):
	mvn dependency:copy \
	  -Dartifact=com.fasterxml.jackson.core:jackson-annotations:3.0-rc5 \
	  -DoutputDirectory=web \
	  -Dmdep.stripVersion=false

web/$(JACKSON_CORE_JAR):
	mvn dependency:copy \
	  -Dartifact=tools.jackson.core:jackson-core:3.1.0 \
	  -DoutputDirectory=web \
	  -Dmdep.stripVersion=false

web/$(JACKSON_DATABIND_JAR):
	mvn dependency:copy \
	  -Dartifact=tools.jackson.core:jackson-databind:3.1.0 \
	  -DoutputDirectory=web \
	  -Dmdep.stripVersion=false

web/$(CLOJURE_JAR):
	mvn dependency:copy \
	  -Dartifact=org.clojure:clojure:1.12.0 \
	  -DoutputDirectory=web \
	  -Dmdep.stripVersion=false

web/$(CLOJURE_SPEC_JAR):
	mvn dependency:copy \
	  -Dartifact=org.clojure:spec.alpha:0.5.238 \
	  -DoutputDirectory=web \
	  -Dmdep.stripVersion=false

web/$(CLOJURE_CORE_SPEC_JAR):
	mvn dependency:copy \
	  -Dartifact=org.clojure:core.specs.alpha:0.4.74 \
	  -DoutputDirectory=web \
	  -Dmdep.stripVersion=false

dev-jars: $(WEB_JARS)

# ============================================================
# shim — compile JDK shim classes, with their resources → jdk-shim/bundle.bin
# ============================================================
jdk-shim/bundle.bin: build-shim.sh $(shell find jdk-shim -path jdk-shim/out -prune -o -path 'jdk-shim/*/*' -type f -print 2>/dev/null)
	./build-shim.sh

shim: jdk-shim/bundle.bin

# ============================================================
# test-bundle — compile test Java classes → test-classes/bundle.bin
# ============================================================
test-classes/bundle.bin: build-test-bundle.sh compile-compact.mjs web/javac.js jdk-shim/bundle.bin $(shell find test-sources -name '*.java' 2>/dev/null)
	./build-test-bundle.sh

test-bundle: test-classes/bundle.bin

# ============================================================
# clj-smoke — Clojure validation bundle + tests (not part of default test/deploy)
# ============================================================
clj-smoke-bundle:
	./build-clj-smoke.sh

clj-smoke-test: clj-smoke-bundle shim
	cargo test --package jvm-core --test clojure_integration_test clojure_smoke -- --ignored --exact

clj-upstream-test: clj-smoke-bundle shim
	cargo test --package jvm-core --test clojure_integration_test clojure_upstream_ -- --ignored --nocapture --test-threads=1

clj-upstream-coverage:
	bash scripts/clj-upstream-coverage.sh

clj-smoke-bundle-docker:
	docker-compose run --rm clojure make clj-smoke-bundle

clj-smoke-test-docker:
	docker-compose run --rm clojure make clj-smoke-bundle
	docker-compose run --rm java make shim
	docker-compose run --rm rust cargo test --package jvm-core --test clojure_integration_test clojure_smoke -- --ignored --exact

clj-upstream-test-docker:
	docker-compose run --rm clojure make clj-smoke-bundle
	docker-compose run --rm java make shim
	docker-compose run --rm rust cargo test --package jvm-core --test clojure_integration_test clojure_upstream_ -- --ignored --nocapture --test-threads=1

clj-upstream-coverage-docker:
	docker-compose run --rm clojure make clj-smoke-bundle
	docker-compose run --rm clojure make clj-upstream-coverage

# ============================================================
# javac — build web/javac.js from web/javac.ts
# ============================================================
web/javac.js: $(shell find web -name '*.ts' 2>/dev/null)
	npm run build:javac

javac: web/javac.js

# ============================================================
# wasm — compile Rust core to WebAssembly → jvm-core/pkg/
# ============================================================
jvm-core/pkg/jvm_core_bg.wasm: $(shell find jvm-core/src -name '*.rs' 2>/dev/null) jvm-core/Cargo.toml
	wasm-pack build jvm-core --target web

wasm: jvm-core/pkg/jvm_core_bg.wasm

# ============================================================
# test — run compiler tests (npm test)
# ============================================================
test: web/javac.js
	node --experimental-strip-types --test web/javac.test.ts

# inference-diff — compare generic type inference with the JDK's javac on generated programs
SEED  ?= 1
COUNT ?= 1000
inference-diff: web/javac.js
	node web/inference-diff.mjs $(SEED) $(COUNT)

launcher-test: jdk-shim/bundle.bin test-classes/bundle.bin jvm-core/pkg/jvm_core_bg.wasm
	node --experimental-strip-types --test web/launcher.test.ts

# ============================================================
# dist — assemble deployable static files in dist/
# ============================================================
dist: web/javac.js jdk-shim/bundle.bin jvm-core/pkg/jvm_core_bg.wasm $(WEB_JARS)
	rm -rf dist
	mkdir -p dist/pkg dist/bundle
	sed \
	  -e "s/__BUILD_TIMESTAMP__/$$(date +%s)/g" \
	  -e 's|\.\./jvm-core/pkg/|./pkg/|g' \
	  -e 's|\.\./jdk-shim/bundle\.bin|./bundle/shim.bin|g' \
	  web/index.html > dist/index.html
	cp web/javac.js                       dist/javac.js
	cp web/launcher.js                    dist/launcher.js
	cp jvm-core/pkg/jvm_core.js          dist/pkg/jvm_core.js
	cp jvm-core/pkg/jvm_core_bg.wasm     dist/pkg/jvm_core_bg.wasm
	cp jdk-shim/bundle.bin               dist/bundle/shim.bin
	set -e; for jar in $(ALL_JAR_NAMES); do cp web/$$jar dist/$$jar; done
	@echo ""
	@echo "==> dist/ contents:"
	@find dist -type f | sort
	@echo "Total size: $$(du -sh dist | cut -f1)"
	@echo ""
	@echo "To deploy: make deploy GCS=gs://bucket/path"

# ============================================================
# deploy — upload dist/ to GCS (requires GCS= argument)
# ============================================================
# Usage: make deploy GCS=gs://my-bucket/path
# Compares local MD5 with remote before uploading (incremental).
# Scripts, the wasm module and the shim are stored gzip-compressed with
# Content-Encoding: gzip, which browsers decompress; gzip -n keeps the
# compressed bytes, and so their MD5, the same for the same input.

GCS ?=

deploy: dist
ifndef GCS
	$(error Usage: make deploy GCS=gs://bucket/path)
endif
	@echo "==> Uploading to $(GCS) (incremental) ..."
	@upload_if_changed() { \
	  local src="$$1"; shift; \
	  local dst="$$1"; shift; \
	  local local_md5; \
	  local_md5="$$(md5 -q "$$src" 2>/dev/null || md5sum "$$src" | cut -d' ' -f1)"; \
	  local remote_md5; \
	  remote_md5="$$(gcloud storage objects describe "$$dst" --format='value(md5_hash)' 2>/dev/null || true)"; \
	  local local_md5_b64; \
	  local_md5_b64="$$(printf '%s' "$$local_md5" | xxd -r -p | base64)"; \
	  if [ "$$local_md5_b64" = "$$remote_md5" ]; then \
	    echo "  skip (unchanged): $$(basename "$$src")"; \
	    return 0; \
	  fi; \
	  echo "  upload: $$(basename "$$src")"; \
	  gcloud storage cp "$$src" "$$dst" "$$@"; \
	}; \
	upload_gzip_if_changed() { \
	  local src="$$1"; shift; \
	  local dst="$$1"; shift; \
	  gzip -9 -n -c "$$src" > "$$src.gz"; \
	  upload_if_changed "$$src.gz" "$$dst" --content-encoding=gzip "$$@"; \
	}; \
	upload_gzip_if_changed dist/javac.js                    "$(GCS)/javac.js"                    --cache-control="public,max-age=31536000" --content-type="text/javascript; charset=utf-8"; \
	upload_gzip_if_changed dist/launcher.js                 "$(GCS)/launcher.js"                 --cache-control="public,max-age=31536000" --content-type="text/javascript; charset=utf-8"; \
	upload_gzip_if_changed dist/pkg/jvm_core.js             "$(GCS)/pkg/jvm_core.js"             --cache-control="public,max-age=31536000" --content-type="text/javascript; charset=utf-8"; \
	upload_gzip_if_changed dist/pkg/jvm_core_bg.wasm        "$(GCS)/pkg/jvm_core_bg.wasm"        --cache-control="public,max-age=31536000" --content-type="application/wasm"; \
	upload_gzip_if_changed dist/bundle/shim.bin             "$(GCS)/bundle/shim.bin"             --cache-control="public,max-age=31536000" --content-type="application/octet-stream"; \
	for jar in $(ALL_JAR_NAMES); do upload_if_changed dist/$$jar "$(GCS)/$$jar" --cache-control="public,max-age=31536000" --content-type="application/java-archive"; done; \
	echo "  upload: index.html (always)"; \
	gcloud storage cp dist/index.html "$(GCS)/index.html" --cache-control="no-cache" --content-type="text/html; charset=utf-8"
	@echo ""
	@echo "==> Done: $(GCS)/"

# ============================================================
# docker-playground — build all artifacts via Docker then start web server
# ============================================================
# Requires: Docker (or OrbStack). Runs dev-jars, wasm, shim, javac, dist in containers, then docker-compose up (web only).
docker-playground: dist-docker
	@echo "==> Starting web server (docker-compose up)..."
	docker-compose up

# Build dist via Docker (all artifacts built in containers)
dist-docker:
	@echo "==> Building artifacts in Docker..."
	docker-compose run --rm java make dev-jars
	docker-compose run --rm rust make wasm
	docker-compose run --rm java make shim
	docker-compose run --rm node make javac
	docker-compose run --rm node make dist
	@echo "==> dist/ ready."

# ============================================================
# clean — remove generated artifacts
# ============================================================
clean:
	rm -rf dist
	rm -rf jdk-shim/out jdk-shim/bundle.bin
	rm -rf test-classes
	rm -f  web/javac.js
	rm -rf jvm-core/pkg
