DEVELOPER_DIR ?= /Applications/Xcode.app/Contents/Developer
export DEVELOPER_DIR
JOBS ?= 4

.PHONY: generate build test

# The engine, on this Mac, without a simulator.
test:
	xcrun swift test --package-path MonadKit -j $(JOBS)

generate:
	xcodegen generate --spec project.yml

build: generate
	xcodebuild -project Monad.xcodeproj -scheme Monad -destination 'generic/platform=iOS Simulator' \
	  -derivedDataPath build/DerivedData -jobs $(JOBS) CODE_SIGNING_ALLOWED=NO build
