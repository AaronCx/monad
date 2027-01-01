# 0029: the computer stays awake while it is needed from a phone

Date: 2027-01-01
Status: accepted. To wake a computer that sleeps is not part of this.
Context: a computer that falls asleep takes its sessions with it. A turn stops in the middle, a question from it cannot be answered, and no phone gets
through, whichever way it takes (records 0014 and 0023). Until now monad did nothing about that.

## Question

When does monadd keep its computer from falling asleep, by what means, and when does it not, so that nobody finds an empty laptop in a bag?

## Decision

**While it is needed, and not otherwise.** These keep it awake, and each has an end:

- **A turn that runs**, on any backend, also one that was started at the computer, and a mixed turn. Until it is over, or somebody stops it: a vendor
  that never answers the stop would otherwise keep the computer awake for good, for a session that is idle everywhere.
- **A review from its beginning**, for an hour at most until its turn, which then counts as any other. Before that it fetches the pull request, installs what
  that needs and runs the checks. This can take many minutes, and no session works meanwhile. Nobody can stop it, and
  a linter that hangs, or a git that waits for a password, would keep the computer awake for good.
- **A question that waits for an answer**, for 30 minutes from the last thing that happened in its session. A turn that waits for a person counts as its
  question and not as a turn: nobody may come back to it before the morning.
- **A request of a paired phone**, for 10 minutes. It counts where the phone has proved itself and every other check has let it through (record 0014): not
  a pairing, not a stranger in the network, not a request that somebody sends again, not a phone that was removed, whose last request counts no more from then on.
  Otherwise anybody near could drain a laptop.

A minute or two follow the last of them, so that nothing is let go and taken again between two turns. An open event stream alone does not count: behind
`tailscale serve` monadd cannot tell a phone that reads from one that vanished. All of these minutes are reckoned with a time that only goes forward, and not with the
computer's clock: when that is put back by five hours, ten minutes stay ten.

**Three words.** `monad daemon awake` says how it is now and why. `turns`, the default, is the above. `always` holds for as long as the computer is plugged in,
for one that is to be there for the phone at any time. `never` switches all of it off. The word is in `$MONAD_HOME/awake.json`, a file of its
own: an older monadd refuses an `app.json` with a field that it does not know, and then no phone gets in, while it does not look at this one.

**On battery** `always` counts for nothing, and what `turns` has counts until less than 20 percent are left. Then monadd lets go, also in the middle of a
turn: a turn that stops can be taken up again, and sleep keeps what is open, which an empty battery does not. A battery that does not say how full it is counts as low. Where the
system does not say whether it is plugged in, `turns` holds and `always` does not.

**Only the sleep of an idle computer.** The screen may go dark. A closed lid, a low battery and a person's own "Sleep" still send it to sleep, and no setting
of the computer changes. On Linux there is an exception, below.

**What holds is monadd's own, and ends with it,** also when monadd is killed hard. There is one at most, and only that very one is ended, never one by its name:

| System | What | How it ends with monadd |
|---|---|---|
| macOS | `/usr/bin/caffeinate -i -w <monadd's process number>` | it watches monadd, and ends when that is gone |
| Windows | `SetThreadExecutionState`, called by monadd itself, as it asks Windows for other things (`own-ports.ts`). No other program, no window | Windows forgets it with the thread that asked |
| Linux | `systemd-inhibit --what=idle:sleep`, with a shell that waits for the end of its input. Only monadd has the other end of that | the input ends, so the shell does, and so the lock |

Not `caffeinate -s`, which only counts while plugged in: what it asks for is "not supported in any OS X releases" in Apple's own header. Whether it is
plugged in monadd looks at itself, with `pmset -g batt`, `GetSystemPowerStatus` and `/sys/class/power_supply`, once a minute while anything depends on it.

**Linux.** systemd's own sleep of an idle computer is held off by `idle`. A desktop has a timer of its own and then asks systemd for sleep, which only `sleep` holds
off. systemd cannot tell that from a person who picks "Suspend", so that can be refused, or ask for a password, while monadd holds. The command says so,
and that `never` is the way out. Who is not signed in at the computer itself may not be allowed to hold off `sleep`: then it is `idle` alone. Where there is no systemd-inhibit, or it
refuses both, `monad daemon awake` says so in a sentence, and monadd tries again each minute while something needs it. In WSL this holds the Linux there, and not Windows.

**What it costs.** What is needed is counted from memory, once a minute while it is held. Nothing is written to the database, and a phone's request only leaves the time. Where nothing holds yet, the
looking and the starting begin behind that request, which does not wait for them. Where it cannot be held, requests do not make monadd try: the next minute does.

**No phone hears of it.** Whether a computer may fall asleep would be good to know there, but the answer about the machine has no place for it, and its
examples are kept by the app too. A phone can neither read nor change the word: both need the daemon's token.

## What it does not do

- A phone that only reads, and asks for nothing for ten minutes, or that comes back an hour after a long turn has ended, can find the computer asleep. `always` is for that.
- `monad exec` is a process of its own without monadd, and holds nothing.
- A Mac that wakes for a moment in the dark to look after itself is not kept awake by this, as Apple's header says.
- A Windows laptop with Modern Standby can fall asleep on battery all the same: as far as is known here, Windows ends such a request by itself there, about five minutes
  after the computer would have gone to sleep. So a long turn can stop although `monad daemon awake` says that the computer stays awake, because monadd does not hear of it. Plugged
  in it holds. Microsoft's page on this was not read again for this record, and nobody has tried it.

## Measured

On macOS 27.2, on a Mac without a battery: `pmset -g assertions` named caffeinate's hold 27 ms after the start. When the process that it watched was killed with -9, it was
gone 9 ms later. Started for a process that was gone already, it ended after 18 ms. `pmset -g batt` took 38 ms.

In a container with Ubuntu 24.04, which has no systemd, with a made-up `systemd-inhibit` that starts what it is given: when the process that holds was killed with -9, the shell and `cat`
ended, also while two programs lived on that the same process had started later. So those do not get hold of the pipe.

## Considered

- **Awake for as long as a phone is paired.** A laptop would never sleep again from the day of the pairing.
- **Counting an open stream.** A phone in a pocket leaves one open now and then, and nobody tells monadd.
- **`powercfg`, `pmset` with a value, or a file for systemd.** They change the computer's own settings, and stay when monadd does not.
- **A PowerShell that lives beside monadd on Windows.** It can outlive monadd, costs its memory, and can show a window. Where Bun cannot call Windows itself, as on ARM,
  monad says so instead.

## Tests

`apps/daemon/test/awake.test.ts` has the rules, with a clock of its own and a made-up holder. `awake-hold.test.ts` has the real caffeinate, the real systemd-inhibit where a systemd answers,
Windows itself, and how each power source is read. `awake-monadd.test.ts` has a real monadd that is asked, told, ended and killed. `app-server.test.ts` has who counts as a paired phone,
`review.test.ts` a review whose checks still run, and `apps/cli/test/awake.test.ts` the command. Nothing in them waits for a computer to fall asleep.

Those for systemd and for Windows ran on GitHub's machines (2027-01-01). `systemd-inhibit --list` and `powercfg /requests` named the hold, and no longer after an end or a `kill -9`.

Never tried so far: Linux with a desktop, a laptop on battery on any system, and a computer that would really have fallen asleep.
