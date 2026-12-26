# 0022: monadd starts by itself on a Mac

Date: 2026-12-26
Status: accepted, for macOS. Windows comes with milestone 8 of the phone app's brief, and Linux has no plan yet.
Context: a phone reaches a computer only while monadd runs there. Until now somebody had to start it by hand, at the computer or over SSH, after
each restart and each crash. The brief asks for `monad daemon install`, and that the app is back "without a hand" after monadd was ended by force.

## Question

Who starts monadd, when, and with what, so that it is there after a restart and after a crash, and stays off when a person stopped it?

## Decision

`monad daemon install` gives launchd, the part of macOS that starts programs, a job of the person's own: a LaunchAgent, in
`~/Library/LaunchAgents/sh.monad.monadd.plist`. Nothing does that unasked.

**When it starts.** At sign-in at the Mac's own screen, and again after every end that is not one with 0. monadd ends with 0 only when it was asked to. After
a crash launchd starts it at once, or ten seconds after its last start where that is later.

**A stop is a stop.** `monad daemon stop` takes the job from launchd, which ends its monadd, after half a minute by force. The file stays. So monadd is off
until the next sign-in, or until a command needs it: `monad run`, `monad ls` and an editor's bridge start it as they do without a job. To
end monadd alone would not do: in the seconds after a crash none runs, and launchd is about to start one.

**Not before the sign-in.** A job that starts with the computer (a LaunchDaemon) needs an administrator, and the harnesses would find the
person's keychain locked, where some of them keep their login. On a Mac that asks for a password after a restart, monadd is there once somebody has
typed it.

**Where a job is, launchd starts monadd.** `monad daemon start`, and each command that starts monadd when none runs, ask launchd first. Else such a monadd
would run without anybody who starts it again. Over SSH after a restart, before the sign-in, launchd cannot. Then monadd starts as it
does without a job, and the one that launchd wants to start at the sign-in finds its port taken by a monadd, and ends with 0. That first one
does not come back after a crash until it is stopped and started once, and `monad daemon status` says so. `MONAD_DAEMON_BIN` still says which monadd starts, and
then launchd has no part in it. Where the program of the job is gone, because monad was moved, monadd starts without launchd and the command says what to do.

**What it gets.** launchd gives a job nearly no environment. The file has four things of the terminal that ran the command: the folders of `PATH` that
are whole paths, the language settings (`LANG`, `LC_ALL`, `LC_CTYPE`), `MONAD_APP_MIXED`, and monad's state directory. No key gets into it, and no proxy's
address, which can hold a password: whoever needs a proxy starts monadd by hand. `install` and `daemon start` name what is in the terminal and
will be missing. `monad model add` keeps a key. After a change of `PATH` `install` has to run again. `MONAD_APP_MIXED` stays then, unless the
terminal has another value for it, also an empty one.

**Installing stops the monadd that runs**, so it refuses while a session is at work or waits for an answer, a mixed one too. `uninstall` does the same. What can
be refused is tried before monadd stops, and where launchd does not take the job, monadd runs again without it and an earlier job's file stays.

**One for an account.** The job is for `~/.monad`. With another `MONAD_HOME` the command refuses.

**Full speed.** launchd slows down the programs of an ordinary job, and a session builds and tests. So the job is an `Interactive` one, which has the
limits of an app: none.

## What it changes for a session

- **Protected folders.** macOS asks before a program reads in Documents, Desktop, Downloads, or on another disk, and remembers the answer for the program that
  is responsible. That was the terminal, and now it is monadd. The question appears at the Mac's screen, and what reads there waits. The command says so.
  monad's programs are not signed with a developer's certificate, so a new version can be asked about again.
- **The keychain** is the signed-in person's. A monadd that was started over SSH cannot always read it.
- **What monadd left behind.** When monadd ends, launchd tells what is left of its process group to end. That is what a crash left of the vendors' programs.

## Measured

On macOS 27.2.1, with a job of its own, and with the finished programs on 27.3: a job that was killed starts again in the same second when it had run longer than its shortest time (10 seconds
unless the file says another), and waits for the rest of it otherwise; `launchctl kickstart` waits for that too. One that ended with 0 stays `not running`. After
`launchctl bootout` the job is there until its program has ended. A program that Bun runs may have 1,048,576 files open, although launchd gives a job 256.

## Considered

- **Starting it from the shell's profile.** It would start with each terminal, and with none after a restart.
- **A login shell as the job**, to have the whole environment. What a profile prints, asks or starts would be part of monadd's start, and keys would come along unseen.
- **Trying again and again beside another monadd.** That would bring it back after a crash of the first one, but `monad daemon stop` would stop the first one
  and launchd would start the second in the next seconds.

## Tests

`apps/cli/test/autostart.test.ts` runs the commands with the real launchd of the Mac, with a job of the test's own name and a state directory of its own: a
monadd that is killed, stopped, started, replaced and removed, stopped right after a crash or while it hangs, monad moved, two installs or starts at the same time, a session at
work, and nobody signed in. `MONAD_LAUNCHCTL_BIN` puts `test/fixtures/own-launchctl.ts` in between, which changes the name. Nothing tries a real
sign-in, a job that somebody switched off in the settings of macOS, or its questions about folders.
