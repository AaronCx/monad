# 0022: monadd starts by itself

Date: 2026-12-26, and Windows and Linux since 2027-01-01
Status: accepted, for macOS, Windows and Linux. On Windows and Linux nobody has used it yet: see "Tests".
Context: a phone reaches a computer only while monadd runs there. Until now somebody had to start it by hand, at the computer or over SSH, after
each restart and each crash. The brief asks for `monad daemon install`, and that the app is back "without a hand" after monadd was ended by force.

## Question

Who starts monadd, when, and with what, so that it is there after a restart and after a crash, and stays off when a person stopped it?

## Decision

`monad daemon install` asks the part of the system that starts programs, as the person's own and with no administrator: launchd on a Mac, the Task
Scheduler on Windows, systemd on Linux. `monad daemon uninstall` takes it back, and `start`, `stop` and `status` go through it. The words are the same everywhere.
Nothing does that unasked, and `monad setup` asks. This section is about a Mac, and holds for all three but for what the next two say.

There it is a LaunchAgent, in `~/Library/LaunchAgents/sh.monad.monadd.plist`.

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

## On Windows

**The task.** It is called `monadd-` and the account's SID, because all accounts share one list, and its description says what made it. A task or a value of that
name that monad did not make is left alone, also by a start and a stop. Two things start it: the sign-in of this account, and every five minutes. Of a task that runs Windows starts no
second one (`IgnoreNew`), so the five minutes bring back a monadd that crashed and do nothing else. What Windows calls "restart on failure" is for a task that could not
start, and not for a program that ended with an error, so it is not used. The task has no more rights than any program of the person, no password, no end after three
days, and runs on battery. Its priority is that of a program somebody starts: a task's is lower, and the builds of a session would have that too.

**What starts is `monadd --by-itself`.** A task has no place for an environment or a log. So that first program reads `~/.monad/by-itself.json`, starts monadd with what
stands there, and stays as long as it runs: Windows then sees a task at work, and the code that monadd ended with. It does not load the daemon and takes a third
of its memory. Where a monadd runs already, or the file is gone, it ends with 0, so the task is not shown as failed.

**No window.** Windows opens a console window for each program that is made for a console, where nobody has one. So `monadd.exe` is built without. Bun's
`--windows-hide-console` is for that and does nothing in 1.3.14 (READ in its source, and seen on GitHub's Windows), so monad's build writes the two bytes that say it itself
(`apps/daemon/src/build.ts`). `install` reads in the program whether it is such a one. From source it refuses. A `monadd --help` in a terminal
prints nothing there in return, unless its output goes into a file or a pipe.

**A stop holds longer than on a Mac.** After five minutes the task would bring monadd back. So `monad daemon stop` switches it off, also for the next sign-in, and
`monad daemon start` or another command that needs monadd switches it on. What counts is that it stands in `by-itself.json`, which the first program goes by, whatever started it: an account that
made its task in an administrator's terminal may not be able to change it later, and Windows can have a task that it was too slow to speak of. So a stop is the same without a task.
Where Windows does not let it switch the task on again, the command says so, and what helps.

**Where Windows takes no task,** or `schtasks` does not answer for 15 seconds, `install` looks whether one is there all the same. One of monad's that starts this program is as good.
Otherwise monadd goes into the account's list of what starts at a sign-in (the value `monadd` in `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`). Nothing brings it
back after a crash then but the next command, and `install` and `status` say so, with a "perhaps" where Windows has an earlier task of monad's or does not say.

**Not before the sign-in.** After a restart, also one for an update, the computer waits for its person. A task that runs without one needs the account's
password in Windows' keeping, and would be among the services, away from the sign-ins that the harnesses use. Over SSH with nobody signed in at the screen, Windows says that it
has started the task and does not. So monad looks for the monadd, and starts one itself after 15 seconds.

**Paths.** The program's path stands in the task's XML, escaped, and not on a command line. Only what Windows would put something else in place of (`%NAME%` and `$(`) is refused.

## On Linux

**The unit** is `~/.config/systemd/user/monadd.service`, and its first line says what made it. Another service of that name is left alone. systemd starts it again after
every end but one with 0, and never gives up: after 10 seconds, and then less and less often up to a minute. A systemd before version 254, such as Debian 12's (252), cannot do the second. With one, a monadd
that can never start, as when another program has its port, is started every 10 seconds for good, which is what launchd does too. `monad daemon stop` stops it until the
next sign-in, as on a Mac. A build that takes all the memory ends alone, and not monadd with it.

**The program's path** can have any letter but a control character. systemd reads `%`, `$`, quotes and backslashes in its own way, so each is escaped. Since it takes no program whose own path has a quote
or a backslash, `/bin/sh` is the program and becomes monadd at once (`exec`). It also leads the output into `monadd.log`, as launchd does.

**Signed out means stopped.** Linux ends what an account started when its last session ends, over SSH too, unless the account "lingers" (`loginctl enable-linger`).
With that it runs from the start of the computer on, without a sign-in. That is a decision about the whole account, so `install` says what it means and asks at a terminal, and a no is the default.
What monad switched on stands in the unit, and `uninstall` takes that back too. Where it was on before, it stays.

**Without a systemd** it says so and changes nothing: in a container, in WSL where `/etc/wsl.conf` does not ask for one, and after `su` or over an SSH that opens no
session, where it gives the command that helps. By hand monadd starts everywhere. `uninstall` takes the unit and its link away itself there, and says that systemd can still know it.

## What it changes for a session


- **Protected folders** of a Mac. macOS asks before a program reads in Documents, Desktop, Downloads, or on another disk, and remembers the answer for the program that
  is responsible. That was the terminal, and now it is monadd. The question appears at the Mac's screen, and what reads there waits. The command says so.
  monad's programs are not signed with a developer's certificate, so a new version can be asked about again.
- **The keychain** of a Mac is the signed-in person's. A monadd that was started over SSH cannot always read it.
- **What monadd left behind.** When monadd ends, launchd tells what is left of its process group to end. That is what a crash left of the vendors' programs. systemd ends whatever
  monadd ever started and is still there.

## Measured

On macOS 27.2.1, with a job of its own, and with the finished programs on 27.3: a job that was killed starts again in the same second when it had run longer than its shortest time (10 seconds
unless the file says another), and waits for the rest of it otherwise; `launchctl kickstart` waits for that too. One that ended with 0 stays `not running`. After
`launchctl bootout` the job is there until its program has ended. A program that Bun runs may have 1,048,576 files open, although launchd gives a job 256.

The first program on Windows takes 54 MB and the whole monadd 154 (on macOS, with the same Bun).

Not measured: everything that the Task Scheduler and systemd do. It is from their documentation, and CI looks at it (below).

## Considered

- **Starting it from the shell's profile.** It would start with each terminal, and with none after a restart.
- **A login shell as the job**, to have the whole environment. What a profile prints, asks or starts would be part of monadd's start, and keys would come along unseen.
- **Trying again and again beside another monadd.** That would bring it back after a crash of the first one, but `monad daemon stop` would stop the first one
  and launchd would start the second in the next seconds.

- **A service of Windows.** It needs an administrator and runs as another account, which has neither the person's files nor their sign-ins.
- **A task with a program for a console, and something in front that hides the window** (a script for `wscript`, `conhost --headless`). One more program that can be missing or
  forbidden, and the next one that it starts can open a window again.
- **cron's `@reboot`** on a Linux without systemd. It starts nothing again after a crash, and many of these have no cron either.
- **Lingering without a question.** It keeps every other program of the account running too.

## Tests

`apps/cli/test/autostart.test.ts` runs the commands with the real launchd of the Mac, with a job of the test's own name and a state directory of its own: a
monadd that is killed, stopped, started, replaced and removed, stopped right after a crash or while it hangs, monad moved, two installs or starts at the same time, a session at
work, and nobody signed in. `MONAD_LAUNCHCTL_BIN` puts `test/fixtures/own-launchctl.ts` in between, which changes the name. Nothing tries a real
sign-in, a job that somebody switched off in the settings of macOS, or its questions about folders.

`autostart-systemd.test.ts` and `autostart-windows.test.ts` run the same commands with stand-ins for `systemctl` and `loginctl`, and for `schtasks`, `reg` and `whoami`
(`MONAD_SYSTEMD_PROGRAMS` and `MONAD_WINDOWS_PROGRAMS`), on macOS and Linux. The stand-ins read the unit and the task by the rules of the documentation and start
what stands there. So they show what monad asks and says, and not what the systems do.

That is what `apps/cli/test/autostart-on-runner.ts` is for, which CI runs with the finished programs on GitHub's Windows and Ubuntu and which refuses to run elsewhere: the task or unit as the system has it
afterwards, a monadd that is killed and comes back, a stop that holds, a second monadd beside the first, a path with every awkward letter, the list of what starts at a sign-in, and that
nothing is left. On Windows it also asks for the window of each program, and tries the task from an account that is no administrator.

Nothing tries a real sign-in there either, looks at a screen, or uses WSL. Neither was it tried what a virus scanner says of such a task.
