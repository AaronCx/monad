DEVELOPER_DIR ?= /Applications/Xcode.app/Contents/Developer
export DEVELOPER_DIR
JOBS ?= 4

.PHONY: generate build release test uitest

# The engine, on this Mac, without a simulator.
test:
	xcrun swift test --package-path MonadKit -j $(JOBS)

generate:
	xcodegen generate --spec project.yml

build: generate
	xcodebuild -project Monad.xcodeproj -scheme Monad -destination 'generic/platform=iOS Simulator' \
	  -derivedDataPath build/DerivedData -jobs $(JOBS) CODE_SIGNING_ALLOWED=NO build

# The app as a person uses it, on the computers of the demo. Needs a simulator: SIM is its name. iOS 27.1, the oldest that
# the app runs on, exists for the iPhone Duo only. UI can name some of the tests, as xcodebuild wants it.
SIM ?= iPhone Duo
UI ?=
uitest: generate
	rm -rf build/UITests.xcresult
	udid=$$(scripts/sim.sh "$(SIM)") && xcodebuild test -project Monad.xcodeproj -scheme Monad -destination "id=$$udid" \
	  -derivedDataPath build/DerivedData -jobs $(JOBS) -parallel-testing-enabled NO CODE_SIGN_IDENTITY=- \
	  -resultBundlePath build/UITests.xcresult $(UI)

# As it goes to the store, where neither the keys that tests use nor the computer's side of the proof may exist. The other name shows
# that the look is at the right place.
release: generate
	xcodebuild -project Monad.xcodeproj -scheme Monad -configuration Release -destination 'generic/platform=iOS Simulator' \
	  -derivedDataPath build/DerivedData -jobs $(JOBS) CODE_SIGNING_ALLOWED=NO build
	strings - build/DerivedData/Build/Products/Release-iphonesimulator/Monad.app/Monad > build/strings.txt
	grep -q SecureEnclaveKey build/strings.txt
	! grep -E 'Software(Request)?Key|ProofComputer' build/strings.txt
