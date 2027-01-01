// The pinned opencode with monad's gate in place of its shell (decision record 0021).
export { createOpencodeBackend, type OpencodeBackendOptions } from "./backend.ts";
export { OPENCODE_GATE_ENV, runOpencodeGate } from "./gate.ts";
export { nameOf as opencodeProviderName, OPENCODE_PROVIDERS, opencodeHome } from "./home.ts";
export { OPENCODE_HINTS, OPENCODE_UNKNOWN, type OpencodeLookOptions, type OpencodeLooks, opencodeLooks } from "./look.ts";
export { type OpencodeReceiver, unlistedModel } from "./models.ts";
export { OPENCODE_SIGN_INS, type OpencodeSignIn, type OpencodeSignedIn, type OpencodeSignInOptions, opencodeModels, opencodeSignIns, settleSignIn, signInOpencode, signOutOpencode } from "./sign-in.ts";
export { OPENCODE_PASSED_ON, OPENCODE_VERSION, opencodeUnavailable, resolveOpencode } from "./program.ts";
