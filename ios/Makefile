DEVELOPER_DIR ?= /Applications/Xcode.app/Contents/Developer
export DEVELOPER_DIR
JOBS ?= 4
WIDTH ?= 16

.PHONY: generate build release test uitest realtest

# The engine, on this Mac, without a simulator. Left alone, Swift Testing begins all tests of a target at once. Those of MonadModels, more than
# 900, share the main thread, and the clock of each runs while it waits for the others: on a slow Mac that is longer than a test may take. So
# WIDTH of them run at the same time. The tests of LINES have real connections, where nothing may be silent for longer than 20 seconds. Those
# of LONG go through very long texts and very many orders, and keep every processor busy for up to a minute. None of LONG has a limit of time,
# and many of the others have one of a minute. So LINES and LONG run by themselves. All others follow, and all four parts run and count, also
# when one fails.
LINES = ^MonadKitTests\.(NetworkTransportTests|HomeLineTests|RelayLineTests|PairingLineAtHomeTests)/
LONG = ^(MonadKitTests\.(MarkdownTests|ExactTests|PairingInAnyOrderTests|PartsTests|LongFileTests)|MonadModelsTests\.FileTextTests)/
test: export SWT_EXPERIMENTAL_MAXIMUM_PARALLELIZATION_WIDTH = $(WIDTH)
test:
	xcrun swift test --package-path MonadKit -j $(JOBS) --filter '^MonadModelsTests\.' --skip '$(LONG)'; \
	  models=$$?; xcrun swift test --package-path MonadKit -j $(JOBS) --filter '$(LINES)'; \
	  lines=$$?; xcrun swift test --package-path MonadKit -j $(JOBS) --filter '$(LONG)'; \
	  long=$$?; xcrun swift test --package-path MonadKit -j $(JOBS) --skip '^MonadModelsTests\.' --skip '$(LINES)' --skip '$(LONG)' && exit $$((models + lines + long))

generate:
	xcodegen generate --spec project.yml

build: generate
	xcodebuild -project Monad.xcodeproj -scheme Monad -destination 'generic/platform=iOS Simulator' \
	  -derivedDataPath build/DerivedData -jobs $(JOBS) CODE_SIGNING_ALLOWED=NO build

# The app as a person uses it, on the computers of the demo. Needs a simulator: SIM is its name. iOS 27.1, the oldest that
# the app runs on, exists for the iPhone Duo only. UI can name some of the tests, as xcodebuild wants it. Those with a real monadd
# need the computer that `realtest` starts.
SIM ?= iPhone Duo
UI ?= -skip-testing:MonadUITests/RealComputerTests
uitest: generate
	rm -rf build/UITests.xcresult
	udid=$$(scripts/sim.sh "$(SIM)") && xcodebuild test -project Monad.xcodeproj -scheme Monad -destination "id=$$udid" \
	  -derivedDataPath build/DerivedData -jobs $(JOBS) -parallel-testing-enabled NO CODE_SIGN_IDENTITY=- \
	  -resultBundlePath build/UITests.xcresult $(UI)

# The same app with a real monadd on this Mac and every agent, on made-up models. Needs Bun and what `bun install` brings.
realtest:
	scripts/real-computer.sh $(MAKE) -C "$(CURDIR)" uitest UI="-only-testing:MonadUITests/RealComputerTests"

# As it goes to the store, where nothing of `#if DEBUG` may exist: the keys that tests use, the computer's side of the proof, the
# computers of the demo, and the way to a monadd of a test on this device. The other name shows that the look is at the right place.
# The names of types and functions are in this file because it is not stripped. A text as short as MONAD_APP_PORT is not in it, whether
# the code is there or not, so the look is for the names of the functions that take the port, and the code of a test in the place of the camera.
DEBUG_NAMES = Software(Request)?Key|ProofComputer|Fake(Machine|Harnesses|Door|Mixed|Secrets|Network|Home|Line|Photos|Next|Answers)|Demo(Phone|Terminal|Photos|Files)|loopbackPort|codeOfATest
release: generate
	xcodebuild -project Monad.xcodeproj -scheme Monad -configuration Release -destination 'generic/platform=iOS Simulator' \
	  -derivedDataPath build/DerivedData -jobs $(JOBS) CODE_SIGNING_ALLOWED=NO build
	strings - build/DerivedData/Build/Products/Release-iphonesimulator/Monad.app/Monad > build/strings.txt
	grep -q SecureEnclaveKey build/strings.txt
	! grep -E '$(DEBUG_NAMES)' build/strings.txt
	plutil -extract NSPrivacyAccessedAPITypes.0.NSPrivacyAccessedAPITypeReasons.0 raw build/DerivedData/Build/Products/Release-iphonesimulator/Monad.app/PrivacyInfo.xcprivacy
	plutil -extract NSPrivacyAccessedAPITypes.1.NSPrivacyAccessedAPITypeReasons.0 raw build/DerivedData/Build/Products/Release-iphonesimulator/Monad.app/PrivacyInfo.xcprivacy
