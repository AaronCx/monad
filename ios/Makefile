DEVELOPER_DIR ?= /Applications/Xcode.app/Contents/Developer
export DEVELOPER_DIR
JOBS ?= 4

.PHONY: generate build release test

# The engine, on this Mac, without a simulator.
test:
	xcrun swift test --package-path MonadKit -j $(JOBS)

generate:
	xcodegen generate --spec project.yml

build: generate
	xcodebuild -project Monad.xcodeproj -scheme Monad -destination 'generic/platform=iOS Simulator' \
	  -derivedDataPath build/DerivedData -jobs $(JOBS) CODE_SIGNING_ALLOWED=NO build

# As it goes to the store, where the key that tests use must not exist. The other name shows that the look is at the right place.
release: generate
	xcodebuild -project Monad.xcodeproj -scheme Monad -configuration Release -destination 'generic/platform=iOS Simulator' \
	  -derivedDataPath build/DerivedData -jobs $(JOBS) CODE_SIGNING_ALLOWED=NO build
	strings - build/DerivedData/Build/Products/Release-iphonesimulator/Monad.app/Monad > build/strings.txt
	grep -q SecureEnclaveKey build/strings.txt
	! grep SoftwareKey build/strings.txt
