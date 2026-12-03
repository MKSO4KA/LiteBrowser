# LiteBrowser Makefile
# Build, test, package, and run targets for native Windows (GNU toolchain)

# Configuration
CARGO := cargo
CARGO_FLAGS := --release
TARGET_DIR := target/release
EXE_NAME := lite-browser.exe
DIST_DIR := dist
DIST_NAME := LiteBrowser-windows-x64
VERSION := $(shell grep '^version' Cargo.toml | head -1 | cut -d'"' -f2)

# Default target
.PHONY: all
all: build

# Build release executable
.PHONY: build
build:
	$(CARGO) build $(CARGO_FLAGS)

# Rebuild the bundled Violentmonkey fork into assets/violentmonkey.zip.
# The fork lives next to this checkout (../violentmonkey) or wherever -ForkDir points.
.PHONY: vm
vm:
	powershell -NoProfile -ExecutionPolicy Bypass -File tools/build-violentmonkey.ps1

# The same rebuild from a POSIX shell (Linux, macOS, git-bash), for a CI or a machine without
# PowerShell. Pass a fork checkout as an argument when it is not next to this one.
.PHONY: vm-sh
vm-sh:
	sh tools/build-violentmonkey.sh $(FORK)

# Check that assets/violentmonkey.zip is a build of this repository's fork: the build mark matches
# the files it carries and the fork's markers are in it. Run it after touching the patch.
.PHONY: vm-check
vm-check:
	node tools/check-violentmonkey-zip.mjs assets/violentmonkey.zip

# The isolated world's protocol and the page bridge, tested without a browser: both are plain DOM,
# so Node runs them (needs no dependencies and no build).
.PHONY: js-test
js-test:
	node --test tools/tests/userscript-realm.test.mjs tools/tests/page-bridge.test.mjs

# Run the built executable
.PHONY: run
run: build
	$(TARGET_DIR)/$(EXE_NAME)

# Run tests (cross-platform core logic)
.PHONY: test
test:
	$(CARGO) test

# Run clippy lints
.PHONY: clippy
clippy:
	$(CARGO) clippy --all-targets -- -D warnings

# Format code
.PHONY: fmt
fmt:
	$(CARGO) fmt --all

# Check formatting
.PHONY: fmt-check
fmt-check:
	$(CARGO) fmt --all -- --check

# Clean build artifacts
.PHONY: clean
clean:
	$(CARGO) clean

# Create distribution package (zip with exe + README)
.PHONY: dist
dist: build
	@if not exist "$(DIST_DIR)" mkdir "$(DIST_DIR)"
	copy "$(TARGET_DIR)\$(EXE_NAME)" "$(DIST_DIR)\LiteBrowser.exe" >nul
# The release binary imports `WebView2Loader.dll` (cargo copies it into the target dir because
# `webview2-com-sys` links the loader dynamically); without it next to the exe Windows refuses to
# start the process with "WebView2Loader.dll not found", which is why the packaged build must
# carry it. The debug build looked fine only because the DLL sat in `target\debug`.
	@if exist "$(TARGET_DIR)\WebView2Loader.dll" copy "$(TARGET_DIR)\WebView2Loader.dll" "$(DIST_DIR)\WebView2Loader.dll" >nul
	copy "README.md" "$(DIST_DIR)\README.md" >nul
	powershell -Command "Compress-Archive -Path '$(DIST_DIR)\*' -DestinationPath '$(DIST_NAME).zip' -Force"
	@echo Package created: $(DIST_NAME).zip
	@powershell -Command "$$size = (Get-Item '$(DIST_DIR)\LiteBrowser.exe').Length / 1MB; Write-Host \"exe size: $$('{0:N1}' -f $$size) MB\""

# Install to user directory (optional)
.PHONY: install
install: build
	@set INSTALL_DIR=%LOCALAPPDATA%\LiteBrowser
	@if not exist "%INSTALL_DIR%" mkdir "%INSTALL_DIR%"
	copy "$(TARGET_DIR)\$(EXE_NAME)" "%INSTALL_DIR%\LiteBrowser.exe" >nul
	@echo Installed to %INSTALL_DIR%\LiteBrowser.exe

# Uninstall
.PHONY: uninstall
uninstall:
	@set INSTALL_DIR=%LOCALAPPDATA%\LiteBrowser
	@if exist "%INSTALL_DIR%\LiteBrowser.exe" del "%INSTALL_DIR%\LiteBrowser.exe"
	@echo Uninstalled from %INSTALL_DIR%

# Show version
.PHONY: version
version:
	@echo $(VERSION)

# Development: build with debug symbols (faster incremental)
.PHONY: dev
dev:
	$(CARGO) build

# Run debug build
.PHONY: dev-run
dev-run: dev
	target/debug/$(EXE_NAME)

# Full check pipeline (fmt + clippy + test + build)
.PHONY: check
check: fmt-check clippy test build

# Help
.PHONY: help
help:
	@echo LiteBrowser Makefile targets:
	@echo   all        - Build release (default)
	@echo   build      - Build release executable
	@echo   vm         - Rebuild the bundled Violentmonkey fork (assets/violentmonkey.zip)
	@echo   vm-sh      - Same rebuild from a POSIX shell (FORK=<dir> for another checkout)
	@echo   vm-check   - Check the bundled Violentmonkey zip (build mark + fork markers)
	@echo   run        - Build and run
	@echo   test       - Run unit tests
	@echo   clippy     - Run clippy lints
	@echo   fmt        - Format code
	@echo   fmt-check  - Check formatting
	@echo   clean      - Clean build artifacts
	@echo   dist       - Create distribution zip (exe + README)
	@echo   install    - Install to %%LOCALAPPDATA%%\LiteBrowser
	@echo   uninstall  - Remove installed executable
	@echo   version    - Show version from Cargo.toml
	@echo   dev        - Build debug (faster incremental)
	@echo   dev-run    - Build and run debug
	@echo   check      - Full CI pipeline (fmt + clippy + test + build)
	@echo   help       - Show this help