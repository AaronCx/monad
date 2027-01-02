# 0023: A door for the home network, and a relay to it from anywhere

Date: 2026-12-30
Status: accepted. The computer's side and the app's are built. No iPhone has used it yet.
Context: a phone reaches a computer only through Tailscale (record 0014). Its owner wants to reach a session over the Wi-Fi at home without that. Record
0014 bound both listeners to loopback, and said "one door", because a second one with the same routes is a second place to hold.

## Question

What may listen in the network of a house, where anybody who is in it can knock, and how does it stay one door?

## Decision

A TLS 1.3 listener on port 7333 in front of the app's routes, off until the person at the computer opens it. It has the computer's own sign key in its
certificate. The phone knows that key from the pairing and compares nothing else, so nobody in between can read, change or answer anything, and no name, no
authority and no public log has a part in it. The master listener stays as it is: on loopback, and never published.

**A paired phone needs no new pairing**, and what it signs is the same on every way: the address that the code of its pairing had stands in it as
before, wherever the phone connects to. A new phone can pair here too: "Pairing at home" below.

### One door with two ways in

The listener takes part in nothing. It passes bytes on to a second app server on a free port of 127.0.0.1, with the routes, the filters and every check of
record 0014 (`apps/daemon/src/app/direct.ts`, `door.ts`). **Both app servers have one memory:** the numbers of the requests that ran, the one-time numbers for the approval key,
the count of failures and the connections of each phone. With one for each, a request that ran on one way could be sent again on the other, and would run
twice. So a `POST` that came home and is repeated over Tailscale is `request_repeated`, and a yes is one yes, whichever way it took.

What the server behind the door reads in another way (`guard.ts`):

- **The Host** is an IPv4 address, a name in `.local`, or one word, with any port. A name with another dot in it is somebody's in the public DNS, who
  could lead a web page here with it. More it does not keep out: for a name in `.local` anybody in the same network can answer, and for one word often its router, so such a one can lead a
  web page here all the same. Against him stand the certificate, which no browser takes, and the proof. On Tailscale's way it is still exactly the saved address.
- **Tailscale's login** says nothing there, because its sender wrote it himself. A phone that paired over this door has none, and then none is compared
  when it comes over Tailscale later ("The login" under "Pairing at home"). One that paired over Tailscale is refused there with another login, as before. So a phone that lost the
  answer to its pairing may ask again on the other way.
- A browser's headers and Funnel's are refused on both.

### Who gets through

Before this, what a stranger sent was read by Tailscale's program first. Bun's HTTP parser hung for good on five bytes once (record 0014, 1.3.10). So monadd's
HTTP server hears of nobody at this door who has not said something that only a phone of this computer knows:

1. An address outside `10/8`, `172.16/12`, `192.168/16`, `169.254/16` and `127/8` is cut before a byte is read. IPv4 only: a home's IPv6 addresses are
   public ones.
2. TLS 1.3, or nothing.
3. The first request's head has to be there within ten seconds of the connection, and has 16 KiB at most.
4. `Monad-Device` in it names a device or a pairing that this computer knows. Everybody else gets the same bare 401. That is a knock and no proof: the
   proof is checked behind it, as always. A phone that was removed still gets that far, so that it hears so in a signed answer.
5. At most 64 connections wait that have not come so far. Above that the oldest goes of the address that has the most of them, so a flood pushes out only its own.
   Of those that got through, at most 64 may name the same id. Bun ends no quiet connection of the app server's, and a lost phone's id stays known after its removal, so it alone could
   otherwise use up every connection that the computer can have. For one more the one goes on which nothing moved for the longest time. A phone that leaves the Wi-Fi leaves its connections
   behind, and would otherwise be shut out by them when it comes back.

Then the two are joined. A connection on which nothing moves ends after five minutes and a quarter, which is how long the app server waits for a phone that takes nothing of an answer.
A stream has a sign of life every 15 seconds.

### When it is open

`"home": true` in `app.json` switches it on. It is open only while the app listener is (a phone is paired, or pairs), and shut with it. Behind the last phone that the computer removed both stay for one more minute
(record 0014, "The door"): a phone that is paired only here would otherwise never hear that it was removed. In that minute `monad device list` says that the door is open, because it is, and one that was shut does not open. Switching it off cuts what came through it at once,
and leaves the connections over Tailscale alone. A port that is taken is logged once and tried again every 30 seconds, and the rest goes on.
An `app.json` that cannot be read now changes nothing here and is read again as often: without the machine's id in it nobody gets in anyway.

A monadd from before this door does not know `home` and refuses the whole file, so that phones reach nothing. Switch it off before you go back to such a one. One that has the door and not the pairing at home keeps it open ("Pairing at home", under "What gets worse").

### What the phone and the computer hear of it

`GET /app/v1/machine` tells a paired phone, on every way, which ways are open now (capability `ways-v1`):
`"ways":[{"kind":"home","hosts":["192.168.50.20","studio.local"],"port":7333}]`. `hosts` are the computer's addresses in private networks and, as the last, its name in `.local`: a phone that asks
for that name asks everybody around it, so it takes the addresses first. The list is whole, and empty where the door is shut or the computer has no such address, so a phone forgets what is no longer in it. A phone leaves out a `kind` that it does not know.
The answer is signed, so nobody else can send a phone elsewhere. `packages/protocol/src/ways-examples.json` has examples for the app's tests, with a certificate.

At the computer `PUT /v1/app/ways` on the master listener takes `{"home":true}` or `{"home":false}`. monadd writes `app.json` and opens or closes at once, and its answer says how it stands: `ways` as
above, or in `closed` why the door is not open: `nobody_paired`, or `cannot_open` with the reason. It needs no address of Tailscale's for that (until "Pairing at home" it did).
No phone can switch this. A program of the person's can, because it can read the daemon token: that opens a port, and lets nobody in.

### The command

`monad device expose --home` says what opens and where, that others can see it, and what it means for a lost phone, and asks. Without a terminal it needs `--yes`. `monad device unexpose --home` closes it.
`monad device list` says how it stands. `monad device unexpose` ends Tailscale's way and keeps the address in `app.json` while this door may be open. The phones go on signing it: monadd keeps it with each of them since "Pairing at home", and an older one has it only from there. It writes `"withdrawn": true`
beside it: a forward of Tailscale's at that port is another program's from then on, no new phone gets a code with that address, and it goes when this door is closed too. The
port cannot be chosen: the phone hears it with the way, so that can come when somebody needs it.

### One key for two things

The key that signs answers now makes a certificate and signs in TLS as well. No signature can serve as another: every text that monad signs is of
printable letters and line feeds. What a TLS 1.3 server signs has a zero byte behind its first words (RFC 8446, 4.4.3), what a TLS 1.2 server signs, which Bun would do here too, has
the byte 3 at its 65th place (RFC 8422, 5.4), and a certificate begins with the bytes 30 82. A key of its own would have to reach the phones that are paired already.

## What gets worse

- **A lost phone.** Until now taking the phone out of the tailnet, from any browser, shut it out of every computer at once. Where this door is open, that shuts only Tailscale's
  way. What shuts the phone out on every way is `monad device revoke`, on each computer. A finder needs the unlocked phone, and to be in the same network. Marked as lost at Apple it is locked, and a locked phone signs
  nothing.
- **Others in the network see that something answers** on the port, also in a cafe where the computer is. They learn nothing of what is said. They can recognise the
  computer in another network, because its key is always the same.
- **Whoever sees a pairing's code** can take the pairing before the phone does, which the person notices (record 0014). Until now he needed a way into the tailnet for it. Where this door is
  open, a place in the same network is enough. He gets no further than before: the digits do not fit, and he hears no more than that he waits.
- **A flood from the phone's own address**, or from many made-up ones, can take the phone's place among those that wait. A connection that stands is not touched, and Tailscale's way is another.

## Measured

On Bun 1.3.14, macOS:

- `connection` comes before the handshake, with the TLS socket itself. A time limit for one who says nothing can start there; `handshakeTimeout` did nothing.
- `minVersion: "TLSv1.3"` alone lets TLS 1.2 in, and `secureConnection` comes for plain rubbish too. What the connection speaks is right once the first bytes are there, so it is asked then. Bun's
  own client always speaks 1.3 whatever it is told, so curl is the one that tries 1.2 in the test.
- Joined by `pipe`, 32 MiB arrive whole both ways. A TLS connection joined to another TLS connection broke 6 of 6 such transfers in the study, which is why nothing behind the door is TLS.
- **The end of an answer.** Where the server behind the door closes a connection behind a large answer, the phone's side must not be cut with it: 21 of 180 answers came short that way, and none of 180
  when it is ended instead, which lets out what is still on its way. Bun says "end" for a connection that broke only while somebody reads it, so each side also listens for "close".

## Considered

- **Plain HTTP at home**, because the bodies are sealed: the addresses, the sessions' ids and the device's id would be open, and with them the knock.
- **The routes behind a TLS server of Bun's own**, without the join: strangers' bytes would reach the HTTP parser.
- **A certificate of the phone** instead of the knock. It is stronger, but the key is in the Secure Enclave, and a phone that pairs has none that is known. To be looked at again if this
  door ever has to stand in the internet.
- **Tailscale's own address without `tailscale serve`:** `100.64/10` is also what mobile and cable providers use inside.
- **Binding the addresses of the house one by one:** they change with the network, and the door would have to follow.

## Tests

- `apps/daemon/test/direct-door.test.ts`: the listener by itself, with a server behind it that counts. The certificate, the addresses as a table, strangers of seven kinds and none of them behind the door, TLS 1.2, silence, long heads, a
  flood, a database that cannot answer, 32 MiB both ways, a slow reader, an answer behind which the server closes, many connections with one id, each end, quiet connections, a door that closes, and the times that hold where nobody names others.
- `apps/daemon/test/app-home.test.ts`: both ways into one app door with the test phone. A request, a yes, the streams and the failures counted once over both; the filters; every route and none of the master's; when the door is open and where it
  listens; what a phone is told when the network changes; what a port that is taken leaves behind; what a revocation and switching off cut; and the minute behind the last phone, in which nothing opens that was shut.
- `apps/daemon/test/app-door.test.ts` switches it at a real monadd, and `apps/cli/test/device-home.test.ts` runs the commands against one.
- **On Windows an agent kept the port.** Bun marks a listener there as something that programs inherit (1.3.14, measured on 2026-12-30 for `node:net`, `node:tls`, `node:http` and `Bun.serve`). An agent
  that had started while the door was open held port 7333 when it was switched off: who connected then heard nothing, and to open it again failed with a port in use, until that agent ended.
  `packages/engine/src/own-ports.ts` takes the mark away as each of monadd's three ports opens, but not on Windows for ARM, where Bun cannot ask for it. The test in `app-home.test.ts` that starts a
  program while the door is open, and `own-ports.test.ts` for the master listener, are red on Windows without it.
- No test listens on port 7333 or on an address of a network. No iPhone has used the door, and whether a firewall lets a monadd that starts by itself listen was not tried, on no system.

## The relay

Date: 2026-12-30
Status: accepted. Both sides are built. No iPhone has used it yet.

### Question

How does a phone reach the computer from anywhere, without Tailscale and without an account with anybody? The computer sits behind a router that lets nobody in, and the phone has another
address every hour. Both can call out, so both can call a third place that has an address and stays there.

### Decision

**`monad relay --allow <name>` is that place:** a pipe for bytes, port 7334, that the person runs on a small server, or at home behind one port of the router that leads to it. The project runs
none. It is the same program as the command, so a server needs that one file, and neither monadd nor a state directory nor a sign-in of anything there.

What passes is the TLS 1.3 connection between the phone and the door above, with the key from the pairing. So **the relay is trusted with nothing**: it cannot read, change, repeat or
answer anything, nor stand for the computer. It can hold back, cut and count, and so can everybody on the way to it. The line to it has no protection of its own, because that would hide no more than the computer's name there,
and would cost a key more in every pairing. TLS inside TLS also broke whole transfers in Bun ("Measured" above).

#### What is said there

Each connection begins with a line, ended by a line feed (`packages/protocol/src/relay.ts`):

```
computer   LINE
relay      <number>                                16 random bytes, base64url
computer   <sign key> <signature>                  of "monad-relay-v1", a line feed and the number
relay      ok                                      or: no, and the end

phone      CONNECT m-<32 hex digits>:7333 HTTP/1.1 and headers, which count for nothing
relay      <number>                                to the computer, on its line
computer   DIAL <number>                           on a new connection to the same relay
relay      HTTP/1.1 200 OK                         to the phone. From here on the two are one
```

- **A computer's name is the hash of its sign key:** `m-` and the first 32 hex digits of the SHA-256 of the 65 bytes. Nobody can take a name that is not his, nothing has to be handed out or
  stored, and the name says nothing of the computer. It is one word without a dot, for which iOS needs no exception in the app (measured in the study).
- The computer signs a number that the relay made for this connection, so no signature serves twice, and the words before it are in no other text that monad signs. The relay's own address is not in it, because then
  each relay would have to know it. Who carries the words of a computer to another relay gets no more to read than what a relay has. But he can take the computer's line there, and for that time no phone gets through that one ("When the relay moves", "What gets worse").
- **CONNECT is what an iPhone's own HTTP says to a proxy.** So the app needs no wire format of monad's for it.
- The computer opens a new connection for each of a phone, so no connection carries two, and there is nothing to share out between them.
- An empty line every 30 seconds from both sides says that the computer's line lives. Who heard nothing for 75 seconds takes the other for gone. A new line of the same computer takes the place of the one before, which can be
  a dead one that nobody noticed.

#### What a stranger gets

- **Only computers named with `--allow` get a line**, with their own key. A person can name more than one.
- For a computer that is not named and for one that is not here the phone hears the same 502, so nobody can ask which computers there are.
- Everything else is cut without a word: a web page's GET, a POST with a CONNECT in its body, a number that nobody waits for.
- Ten seconds from the beginning of a connection for all that is said before it is a line or joined, and 16 KiB for all of it together. 64 connections that have not said what they are. 32 phones' connections for a computer. Above either number one goes of the address that has the most there:
  the oldest of those that wait, and the one on which nothing moved for the longest time of those that are joined. An IPv6 address counts as its network of 64 bits, because one house has them all.
- **From one address a computer is asked for 16 times within a second.** More are cut, and the computer hears nothing of them. It is told of a phone before it can know that another one ended, so without this limit one address
  alone took all the places that a computer has, cut the phone's running stream there, and had it open a thousand connections a second (measured with 40 ms between relay and computer). Who leaves at once is counted too: a limit on
  those that wait for their computer did not see him, and he kept the phone out all the same.
- A side that reads nothing brakes the other, so the memory stays small. Joined connections on which nothing moves end after five minutes and a half, a little later than the door does it.
- It calls nobody, writes nothing to a disk, and says when a computer comes and goes, and never an address. As the job of a Mac it empties its own log once that is too large ("The Mac at home as the relay", below).

#### monadd's side

monadd keeps one line to the relay (`apps/daemon/src/app/relay-line.ts`) while the person named one and a phone is paired, and opens one more connection for each that a phone asks for. It leads that to a door of its own.
While the relay moves to another server there are two such lines, each as it is here ("When the relay moves", below).

- **A door of the relay's own:** the same TLS listener and app server as for the home network, once more, on a free port of 127.0.0.1. All that comes through the relay has one address there, so with one door for
  both the places of those that wait would be shared, and a flood on one side would take them from the other. While only the relay is on, nothing listens in the home network. What the app servers
  remember is one: a request that ran on any way runs on none again.
- It knows devices and no pairings. Nobody pairs through a relay: a pairing's id gets the bare 401 of every stranger there. The door reads only the first request of a connection, so the app server behind it refuses a
  pairing too. Until that was so, whoever had seen a code and knew the id of a phone, a removed one for instance, could name that first and ask for the pairing behind it.
- **It comes back by itself:** after 1 second, then 2, 4 and up to 60. The wait begins anew behind a line that stood for a minute. Whoever switches it on again, or asks for the same relay once more, has it try at once.
- **After each failed try it looks on 127.0.0.1 at the same port.** Many routers do not take a connection back in that came from inside to their own outer address, and then a relay on the same computer is found all the same.
  A relay on another machine at home needs a router that does that. Where monad itself made this computer the relay, it is looked for here first ("The Mac at home as the relay", below).
- It signs what looks like a relay's number and nothing else. What does not talk like a relay is none, and the reason is said: no connection, no answer within ten seconds, no relay, a relay without this computer's name.
- **Whatever is said on the line, monadd goes on for everybody else.** The line is plain, so that can be anybody on the way to the relay, not only its operator. monadd has 64 places for phones' connections there, twice what a relay
  has. Above that it opens none and ends none, because an end takes its time and numbers can come faster. A place is free again a second after its connection ended, so there are no more than 64 in a second, however fast they are
  cut: the system has only so many ports, and keeps each for a while. A line that says more than 1 MiB within 30 seconds is no relay's, and is cut. Measured on Linux without these three: behind 40,000 numbers in one piece a
  request to the same process waited for 13 seconds, a relay that cut each connection took every port that the system had for that, and one that sent empty lines without end stopped the process for as long as it went on.
- **One that left while something still waited for it is cut here at once.** Bun 1.3.14 says that it ended and sends no more to it, but it never says that the connection is over, and its time limit does not come any more
  (measured on macOS and Linux). Without the cut each large answer that a phone broke off took one of the 64 places until monadd started again, more than 50 of 70 on each of the two. The relay joins its connections in the same way.
- An `app.json` that cannot be read leaves the line as it is. When the last phone removes itself, it ends behind that phone's last answer. When the computer removed it, it ends a minute later, as the door does, so that a phone that is
  away hears it too. A pairing that is open by then keeps the app listener and not the line.

**Switching it on.** `"relay": "<host>:<port>"` in `app.json`, absent by default. The host is a name, an IPv4 address or an IPv6 address in brackets, and the port has to be named. `PUT /v1/app/ways` on the master listener takes
`{"relay":"relay.example.net:7334"}` or `{"relay":null}`, and one beside it ("When the relay moves"), one way at a time, and waits up to five seconds for the first try, so that its answer can say how it went. `relay` in the answer has the address, the computer's
name there, and `state`: `nobody_paired`, `trying`, `connected`, `here` (found on this computer and not at the address, or known to run here), `refused` (it does not have this name), or `unreachable` with the reason in `error`. As with the
other door, an address of Tailscale's stays in `app.json` for as long as one of the ways is on, and an older monadd refuses a file with this field: switch it off before you go back to one.

**What a phone hears:** one more entry in `ways`, with everything that it needs: `{"kind":"relay","host":"relay.example.net","port":7334,"name":"m-53b713696e6d8b0db77292f50a8a90e4"}`. It asks there with CONNECT for the name, and speaks TLS
with the computer behind the 200, with the same check of the key. The relay stands in the list also while the line to it is down: a phone that is away hears nothing new, and needs it for later. **An app that does not know this
kind leaves it out** and keeps the others, so nothing is asked of it. A list that it drops whole for one unknown entry would be the app's fault, and `ways-examples.json` has an answer to try that with.

**The command.** `monad device expose --relay <host:port>` says who can see what and what it means for a lost phone, asks, and prints the line to run on the relay's machine, with this computer's name in it, or how a relay that runs there already gets to know it. `monad device unexpose --relay`
ends it, and what came through it, at once. `monad device list` says how it stands, with the reason of now.

#### What whoever runs it can see

That a computer and a phone talk, when, how much, and the network addresses of both. Never what. Whoever listens on the way there sees the same, with the computer's name.

### What gets worse

- **The relay stands in the internet.** Behind it stands a small amount of code of monad's own on Bun's sockets, with no HTTP server and no TLS. Run it as a user that can do nothing else.
- **Who knows the computer's name can ask for it**, and keep its 32 places busy from enough addresses. From one address he does not get that far, unless the phone comes from the same one, as with somebody in its Wi-Fi. From
  four, some of the phone's new connections found no place, and from sixteen its running stream was cut too (measured with 2,000 requests a second). A large network of IPv6 has as many networks of 64 bits as somebody wants.
  He gets no further than a stranger in the home network, whose limits hold behind it. Tailscale and the network at home are not touched. The name is known to the phone, also to one that was removed, to who runs the relay, and to who
  listens on the way: it stands in plain letters in each CONNECT.
- **It is one more thing to keep alive.** Without it the phone has the ways that it had before.
- **On a Mac the end of a large transfer can be lost** when its sender closes the connection right behind it. Bun 1.3.14 reads no more than 512 KiB at once while other connections wait too, and takes one that the other side has
  ended for finished then, whatever still waits in the system (measured on macOS with 40 connections at a time to a slow reader; on Linux nothing was lost). By itself monadd closes a connection only behind a refusal, which is small, and where
  it means to cut: a removed phone, or a way that is switched off. Otherwise it takes a client that asks for `Connection: close` and reads slowly, and TLS and the length of the answer tell him that it is not whole. The door for the home network joins its connections in the same way.
- **A lost phone** is shut out by `monad device revoke` on each computer, as at home, and no longer by taking it out of the tailnet. The relay has one lever more: whoever stops it shuts out every phone that comes only through it,
  on all computers at once.
- **At home one port of the router has to lead to the relay.** Some providers give a home no public address of its own, and then it does not work there at all. Whoever scans the address finds that something listens on that port, and it says nothing to him.
- **A line that broke without a word is noticed late:** after 75 seconds without a sign, for instance when the computer wakes up. Until then a phone waits for ten seconds and is cut.
- **On a Mac** a monadd that calls a relay in its own network may need the system's leave for the local network. To listen needs none.
- **Left on, it shuts every phone out of an older monadd.** That one refuses the whole `app.json`, and nothing in it mends this afterwards: each of its commands that would change the file fails on it too, and its reason names no relay. What helps then is `monad device unexpose --relay` with
  the newer one, or to take the entry out of the file by hand.

### Considered

- **A relay that the project runs:** an account, or a door for everybody, and a place that sees who talks when. Not for a program that belongs to its user.
- **An opened port that leads to the door itself:** the door would have to take public addresses, and iOS refuses its certificate for a public name (measured in the study: -1200). At home the relay does the same with one program.
- **Punching through both routers** without a third place: that needs a third place for the first word all the same, a program of its own on both sides, and fails between two of the usual networks of mobile providers.
- **TLS on the line to the relay:** see above.
- **More phones on one connection of the computer:** one that reads slowly would have to be kept from holding up the others, which each connection of the system's own does by itself.
- **One door for the home network and the relay,** which is what the study had: see "A door of the relay's own".
- **The relay's address in the pairing's code:** the phone hears it with the ways, signed, and nobody can pair through a relay anyway.
- **Asking the relay how it stands** instead of trying: a relay answers no questions, and a try says the same.

### Tests

- `apps/daemon/test/app-relay.test.ts`: monad's own relay, monadd's line and the app's routes with the test phone. What a removal, `unexpose` and an exchanged key cut on this way and leave alone on the others; one book for every way;
  every byte that the relay saw, without a device's id, a session's id or a route in it; 32 MiB through relay and door; a flood through the relay beside a phone at home, and the other way round; that nothing listens but on loopback; and when
  the line stands.
- `apps/daemon/test/relay-line.test.ts`: the line by itself. What it signs, each reason, the waits, a relay on this computer, a quiet relay, one that asks without end, one that talks without end, a flood at a relay to which the way is long, and the places of phones that leave in the middle of a large answer.
- `apps/cli/test/device-relay.test.ts` runs the commands against a real monadd, and `apps/daemon/test/app-door.test.ts` switches it there.
- `apps/cli/test/relay.test.ts`: the relay with made-up computers and phones. Who gets a line, with another key, another signature and an old one; every limit; what a stranger hears; 32 MiB both ways at once and a slow reader on each side; each end; a quiet
  connection and a quiet line; both IP versions on one port; and the command itself, in a home that stays empty, until Ctrl-C and SIGTERM.
- `packages/engine/test/sockets.test.ts`: how two connections become one, and who goes when too many are there.
- `apps/cli/test/compiled-binary.test.ts` runs the compiled program as a relay. `packages/protocol/test/relay.test.ts` has the name and what is signed.
- Every test listens on loopback, on a port that the system gives, and calls nobody else. None on 7334. The one exception is in CI, where GitHub's Linux machine stands for the server ("A server by one command" and "A server without ssh", below).
- Tried by hand: the compiled program in a Linux container, with no network but loopback, no rights, no environment and nothing that it could write to. Not tried: a server in the internet, a router, and a phone on
  mobile data. The app came in through monad's own relay to a real monadd in a simulator, all on one Mac (`make realtest`).

## A server by one command

Date: 2027-01-01
Status: accepted. Built on the computer's side, and the app needs nothing new for it. Not tried on a rented server yet.

### Question

The relay above needs a server, and until now a person had to build a program of 100 MB, copy it there, write a service for it and find out which firewall is in the way. How does somebody who has never run
a server get there, without an account with us and without giving monad a key to anything?

### Decision

**`monad relay install me@server` does all of it with the person's own ssh.** It looks, says what it would do, asks, does it, asks the relay from here, and only then has monadd call it. `status`, `allow <name>` and `uninstall` go with it.

#### What runs there

- **The same relay, as one text.** `relay-text.ts` bundles `relay.ts` while monad is built, so there is one source for what is said on the line and for every limit, and all tests of the relay run against the text too. It is 11 KB and not minified, because a person should be able to read what
  he lets into his server. For that the relay may import nothing that has a package behind it: the few functions for keys stand in `packages/protocol/src/keys.ts`, without the library that checks everything else.
- **Bun from npm's registry runs it,** 1.3.14, the version that monad itself is built with. The server fetches it, and the script has the SHA-256 of each of the three packages and looks at it before anything is unpacked. So neither npm nor whoever is on the way can put another program there. Above the compiled
  monad it has that nothing of 100 MB goes through the person's own line, and that no build for Linux has to be there.
- **One script for sh does everything** (`relay-server.sh`): `look`, `install`, `allow` and `uninstall`. `install --show` prints it whole. It goes along in ssh's command, packed, so it is never a file that somebody else on the server could change before root runs it, and the terminal stays
  free for sudo's question.
- **Nothing that anybody says becomes a part of it.** It gets ports and the names of computers, and both sides look at each of them against a narrow pattern. What the server says about itself is text to the script, and here only known words with a narrow pattern are taken from its answer.
- It makes one folder, `/opt/monad-relay`, which is root's alone, one unit, and one rule in `ufw` where that is on and has none for the port. Each of them says itself that it is monad's: the folder by a file `made-by-monad`, the unit by its first line, the rule by its comment `monad relay`. What does not
  say so is somebody else's and is neither changed nor taken away. Where such a folder or unit is in the way, or a rule that closes the port, the install is refused before anything is changed. Notes of its own about the rule would be wrong as soon as somebody changes it: `ufw` has one rule for a port,
  and a new one takes the place of the old one without a word.
- **Root starts a program out of that folder,** so nobody else may be able to put one there. The folder has to be root's alone, and so has `/opt` itself, where somebody could otherwise put another folder in its place. Rules that stand beside the rights (ACL) count as a no, because each new folder gets them too.
  No usual server has it so. GitHub's machine does, which is how it was found: CI sees the refusal there first, and then gives `/opt` the rights of a usual server.
- **A run that fails goes back:** to the relay that was there before, or to nothing. Ctrl-C does the same, because the script has a terminal when the person has one. One that could not even go back, as when the server loses its power, is mended by the next, whatever step it was at. Running it again is also
  the update.
- **The service** is the one of the README with these limits: a user that exists only while it runs, no home of anybody, no right but the one for a port below 1024, no connections but the internet's and the system's own, 256 MB of memory (it needs about 50). Each of them is looked at in CI where Linux has it.
  `AF_NETLINK` has to be allowed: the relay asks for the machine's addresses before it listens.

#### Which server

- Debian and Ubuntu with systemd 239 or later, on a processor of 64 bit that Bun has. Everything else is refused before anything is changed, with the way by hand.
- **Port 443 where it is free, and otherwise 7334.** More networks let 443 out. That no web page can use it then is said before the yes. A relay that is there keeps its port.
- **The address has to be one that means the same everywhere.** A private one, one of Tailscale's or a name that only ssh knows is refused, because all would look well from here and the phone would find nobody. `--address` names another.
- Only `ufw` is changed. Another firewall, such as the iptables of Oracle's Ubuntu, stays as it is, and what to run for it is said where the port turns out to be closed: to save such rules for good would save everything else in them too. Whatever could turn somebody away at the entrance counts as one,
  because what a chain of somebody's own does with the port is not to be seen from outside it.

#### What is said

- **Before the yes:** what goes where, which port opens to whom, who can see what, how to take it back, and what cannot be known yet: whether the provider has a firewall in front, whether the server has another one where only root could see that, and whether the phone gets there.
- **At the end no more than was seen.** This computer reaches the relay: it began like a computer and got a number, which nothing else answers. Where it does not, monadd is not told, so nothing changes for the phones. Where monadd then gets no line, for instance because another relay answers at that address, it calls the one from before again. Where `--address` leads elsewhere than ssh does, the two may be two servers, and that is said instead of a success. For the phone there are three steps: to open the app once where it still finds the computer, to
  switch off Wi-Fi and Tailscale, and to open it again. Without the first it does not know of the relay, and without the second it would take another way.
- **monad never sees a password.** ssh and sudo ask at the terminal. One sign-in serves for all steps: they share a connection in a folder of their own, which is ended with the command, also when its window is closed. Only where monad is killed hard does ssh keep it, for five minutes. A new password that the server wants first gets a terminal, and then a new sign-in.
- `~/.monad/relay.json` has the server, the relay's address, whether somebody named that, and where a name in it led, for the commands that come later. It counts for that server alone, by whatever name ssh goes there: `ssh -G` says where a name leads and calls nobody ("Which server it is"). Only the very first one is written before the server is touched. After
  that it changes when monadd calls the new relay, so a failed install on a second server does not lose the first one. The server from before stays in it under `before` until it is taken off or forgotten, also where no phone is paired: what runs there goes on, and nobody else would name it.
- **A relay that is left behind is named.** One on the server before goes on and is open to everybody, so the plan and the end say how to take it off, and once the phones have heard of the new one. `uninstall --gone` is for a server that was given back: it asks nothing there.

### What gets worse

- **There is a server to look after.** The system on it is the person's. monad updates neither it nor the relay by itself.
- **Bun's version is in the script.** A new one needs new sums there, by hand.
- **A phone that is out while the relay moves to another port of the same server** finds the computer only once it was at home or in Tailscale again, because it hears of the new one only there. It is said before the yes. With another server it is not lost ("When the relay moves").
- **Names of computers at the relay are seen by whoever can read its unit**, which is every user on that server. They open nothing.

### Considered

- **The compiled monad on the server:** 100 MB over the person's own line for a part of 11 KB, and a program with a whole agent in it on a machine that should have none.
- **A script from a web page, by `curl | sh`:** the person could not know that it is the one that his monad belongs to.
- **A container:** one more thing to install, and it opens ports past `ufw`.
- **More limits in the unit,** such as a list of system calls: Bun changes what it calls, and a relay that ends without a word is worse than what such a list keeps away from a user without rights.

### Tests

- `apps/cli/test/relay-server.test.ts` runs the script itself, with every sh that is there, on a made-up server: a folder in the place of its disk, and made-up programs for what would change this computer. Look, install, update, another port, allow, uninstall; who is refused; each failure and its way back; killed
  behind each step, then mended or taken away; words that are none.
- `apps/cli/test/relay-install.test.ts`: the install over a made-up ssh that leads to that server, with a real relay on loopback and with a real monadd. What is read before the yes, word for word, and at the end, and what becomes of ssh's connection when somebody ends it. `relay-installed.test.ts`: what comes
  after it, `allow`, `status`, `uninstall`, and a second server.
- `apps/cli/test/relay.test.ts` runs twice, with the command and with the text out of the script.
- `apps/cli/test/relay-on-runner.ts` is a step of CI and not of `bun test`: the compiled monad makes GitHub's own machine a relay, with the real systemd, ufw and Bun. It asks the relay, looks at each limit, starts the service anew, kills it, joins a phone and a computer there, moves it to another port, takes it off and
  finds nothing left, also where somebody removed the unit by hand. Before all that `ufw` gets rules of somebody else's, which have to be there afterwards, word for word. It is the one place where a relay of a test listens in a network, at ports 443 and 8443 of a machine that is thrown away.
- The same step was run once by hand on GitHub's machines with Ubuntu 22.04 (systemd 249), 24.04 and 26.04, and with 24.04 on ARM. All of it held, but for one thing on 22.04: after the uninstall its systemd keeps an empty folder of its own, `/run/systemd/propagate/monad-relay.service`, until the next restart. That is
  systemd's, so it stays. What the step does behind that place was not seen on 22.04.
- Tried by hand in containers without a network: the script with Debian 12 and Ubuntu 24.04 as root, with a made-up systemd, and the whole command with OpenSSH's own ssh and sshd, with a password that had to be changed first and with Ctrl-C in the middle. Not tried: a rented server, its firewalls, sudo with a password, Windows' ssh,
  and a phone.

## When the relay moves

Date: 2027-01-01
Status: accepted. Built on the computer's side. Today's app takes the new relay and forgets the old one; what it could do better is below. No iPhone has tried it.

### Question

A phone that is out knows the relay that it heard of last, and hears of another one only from the computer. Until now monadd dropped the line to the old relay as soon as it was told of a new one. A phone that was out at that moment found nothing any more
until it was at home or in Tailscale once. How does a person change the server without losing a phone?

### Decision

**monadd goes on calling the old relay beside the new one, until a person ends that.** A phone that comes through either of them hears of both.

- **Nobody's clock ends it, and no phone that came through the new one does.** monadd cannot know which phone lies in a drawer. It knows what each phone heard, and says that. `monad relay uninstall` of the old one ends it, `monad device unexpose --relay <address>` of a relay that was put in by hand, and a third place (below).
- **Two at most.** A third would be a second move while the first is not over, and each line is one more place that sees who talks when.
- **Each line is as the one before was:** a door of its own, limits of its own, its own waits after a break. Strangers at one cannot use up the places of the other, and a server that is dead does not hold up the other line. Removing a phone, and the removal of the last one, act on both, because all doors share the devices and the log of requests that ran.
- The old one is to go, so that it does not answer is no failure: one sentence in the log and in the lists, whatever the reason, and `monad relay status` ends with 0 when the present one stands.

#### Which one a phone keeps

Today's app keeps one relay: the first good one in `ways` (`MachineInfo` in `ios/MonadKit`). It drops its line to the other at once and knocks at the new one from then on. An app that knows no relay leaves out both. So the order is what counts.

- **The present one is first,** and the app moves with the first answer that it gets, on whatever way.
- **While only the old one stands, that one is first.** An app that keeps one would otherwise give away the relay that it came through for one that does not answer, as where the new server's relay is not started yet or its provider closes the port, and find nothing until it is at home. It changes back as soon as the line to the new one stands. monadd sees only its own way to the new relay and not
  the phone's: a port that is closed for the phone alone can still cost it its way, and that is why the steps at the end of `monad relay install` have the person try it before the old one goes.
- **For the app, later:** keep both, in the order of the answer; knock at the first and then at the second; and forget one only when the other has answered yes once. The answer needs nothing new for it.

#### What monadd knows of a phone

- `heard`: the relay that was first in the last answer to `GET /app/v1/machine` that went out to this phone. That is the one that an app with one place keeps. It stands with the phone in the database (`app_devices.relay`) and is written when it is another one than before.
- `cameAt`: when it last came through each relay (`app_came_through`), written at most once a minute for a phone and a relay, as `last_seen_at` is. Both go with the phone.
- **Nobody is asked to wait for `cameAt`.** A phone with Tailscale on takes that first and never comes through a relay, so it would look lost for ever. What the person waits for is "has heard of the new relay", and the time is there for the try.
- That an answer went out means that monadd handed on all of it. It can still get lost on the way, and then the phone says the same again a moment later.

`monad device list` says it for each phone, with the command that ends the old line, for as long as there are two. So do `monad relay status` and the end of `monad relay install`. The command stands there only where the old line can go:

| How the two stand | What is said |
|---|---|
| both stand | end the old one once each phone has heard of the new one |
| the new one was found on this computer only, and no phone came through it yet | try it first with a phone that is out, and how to go back |
| only the old one answers | leave it. Where it was found on this computer at the port of both, it can be the new one: then end it, otherwise leave it |
| only the new one answers | a phone hears of it only at home or with Tailscale on. End the old one with `--gone` if it is gone for good, and what to do if its server still runs |
| neither answers | end the old one with `--gone` if it is gone for good, and the same about its server while a phone has not heard of the new one |

Before a line ends stands whether the other one answers, and behind it how that one stands. Of a phone for which nothing is noted that helps, it says that monadd does not know what it has heard of. That is so after an update, and where a phone heard last of a relay that is called no more. The second kind finds nobody until it is at home or in Tailscale,
and monadd cannot tell the two apart. So such a phone is named, and nobody is told that it hears of the new one wherever it is.

**What is said of a server depends on its relay.** Only while the line to it stands is it known that the server runs. Of every other one it is said with an "if": that it costs something, that what monad put there is open, and that somebody there sees who talks when. An ordered server that got another address looks like a second one that is silent,
so the words to delete one that does not answer leave out the server that the new relay is on.

**The app keeps one relay.** With the first answer that has the new one in front it gives up the old one, and it asks only when it is opened, or when somebody pulls its list down. So the steps say to leave an open app and to open it again, and what to do when the phone does not get through the new one:
name the old one again, and open the app once at home or with Tailscale on. At home alone it would only hear of the new one once more.

#### What changes which one

| The person names | monadd calls then |
|---|---|
| another place, while a phone is paired | the new one, and the present one as the old one |
| another place, while no phone is paired | the new one alone: nobody knows the other |
| the old place | the two change places, and neither line ends |
| the same place | the same as before |
| a third place | the new one and the present one. The oldest goes. Where only the oldest still answers and a phone heard last of that one, the commands keep the oldest, and the present one goes: such a phone can come through no other. Where no phone did, the present one stays, also while it does not answer. A phone of which monadd has noted nothing is named, and turns nothing round: nobody knows whether the oldest helps it, and every other one would lose its way. Before the yes stands which phones that costs their way; where there is none, that stands there |
| another port of the same server, by `install --port` | the new port, and the old one from before if there is one. The relay itself has moved, so at the port from before nobody is left to call. A phone that knows only that one is lost until it is at home, as before, and that is said |
| a server by the name of the home at another port than this Mac has, or this Mac by the name of a server, once the name leads to the new one | the new one, and an older one if there is one. The name leads to one place, so no phone finds the one before by it, and that is said ("The address", below) |
| the same server and port by another name | the new name alone: a phone that knows the other name still gets there. Where nobody answers at that one any more, as when the server got another address, no phone does, and that is said instead |

monadd itself refuses a third place with 409 `relay_still_needed` while a phone needs the oldest, unless the request says with `before` which one is to stay. The commands do that behind the yes.

`PUT /v1/app/ways` takes `{"relay":"<host>:<port>","before":"<host>:<port>","calls":["<host>:<port>"]}` too, with null for none beside it. `calls` are the relays that monadd called when the person was asked, the present one first. Where it calls others by now it answers 409 `relay_changed` and changes nothing: otherwise a question that
was open in one terminal would bring back what somebody ended in another, or end what somebody named there. So `calls` can also go without `before`, and with `{"relay":null}`, and the commands send it with every request. Where no phone is paired at the question they leave out `before`: one can be paired until the yes, and then monadd keeps the relay that it knows.
A monadd that can call only one relay calls those words invalid and is told without them. Where a phone could lose something by that, the command has ended before. Such a monadd compares nothing, so the command asks it once more right before: where it calls another relay by now, or a phone was paired since that knows the one that would go, it is told nothing.
Between that look and the request a small gap stays, in which a change by another window is lost. Only a newer monadd closes it. Without `before` the table holds. `relayBefore` in the answer is the old one, as `relay` is the present one, and `relays` in `GET /v1/app/devices` has what each phone knows.

**All of this is the same for a server that was ordered** ("A server without ssh"), and both ways go by the same lines (`relay-reach.ts`). Only the time is another one. Between the first question and the new relay's first answer lie an order, a person's pause and up to ten minutes of waiting. So what becomes of the relays of now
is found out twice: before the order, because that costs something, and when the address is there. The second time the person reads it, and is asked, only where it is something else by then. What monadd calls at that moment is what goes along as `calls`. Nothing is asked during the wait: if somebody changes the relays in it, monadd answers 409,
the address is still in the note, and the same command goes on with it. Whoever goes on with an order on another day reads first what becomes of the relay that he has by then.

#### How it ends

- `monad relay uninstall <old>` ends that line, takes what monad put on the server, and leaves the new one. `monad relay uninstall <new>` leaves the old one, which is the place again. Before the yes stands which phones that hits. Without a server named it changes nothing while there are two, and says of each how it ends. `--gone` does the same for a server that is there no more.
- `monad device unexpose --relay` ends both and names them. With an address it ends that one.
- **A server that was ordered ends at its provider,** and nothing of that needs ssh. It is deleted there, unless another computer of the person's uses it, and then `monad relay uninstall <address> --gone` ends the line. The way back to it is `monad relay install --address <address>`.
- `~/.monad/relay.json` has the server from before under `before`, until it is taken off or forgotten. So the commands that end a line can name the right server. An order that is still open stands beside both. `uninstall` without a server says which ones there are, and how each of them ends. `monad relay status` also names a server from before that monadd calls no more.
  A command that writes this file reads it again behind its question and changes only its own part: an order waits for minutes, and another window can note something in them.
- **What another window did while a command asked stands.** An order that was noted there is not replaced: the command says so and changes nothing. `uninstall --gone` says the same where the order came to its relay meanwhile, because then there is a line to end that nobody was asked about.
- **Two servers with one address** are in that file when a name of the person's own was led from the old one to the new one. The address is the new one's then, and the line to it stays when the old one is taken off. The phones find the new one by what they know already, so nobody waits with the old one.
  monadd looks the name up again only when its line ends, so it can stand at the old server until that is taken off.

#### Which server it is

A name can lead to another server by now. So `relay.json` keeps under `at` the numbers to which it led when the relay was seen there, for each of the two relays and for an order. An address that is a number needs none.

- **One function says whether two are the same server** (`isOnePlace` in `relay-note.ts`). It compares those numbers, and never where the name of a server in the note leads today. A number that nobody named is where ssh itself went, so a word for ssh that leads to another number by now is another server. A server of ssh that the note does not place goes by the host that ssh is given, or by where ssh goes for it.
- **What is printed for a server is looked up at that moment.** Where its name leads to none of its numbers any more, or the note has two by that name, the commands call it by its number: `monad relay uninstall root@203.0.113.5`, or `203.0.113.5 --gone` without ssh. Who is to delete a server at its provider reads the number there too, because by the name he would find the new one.
- **The old name ends nothing of the new server.** A command can be older than the move, or come with `--yes`. Where the note has a word for ssh as that of one server and ssh gets to another one in the note with it, `uninstall` says how each of the two ends and changes nothing. `--gone` does the same with a name that two have.
- **A note has no `at`** where it is from an older monad, which passes over that word in a newer note too, and where ssh goes to the server another way than phones, as through a VPN. Then the same address is taken for the same server, unless its word for ssh is another public number. Nobody can know whether the name led to another one until now, and the text says so.
  Only a relay there that knows this computer settles it. Otherwise a server that only the person can end stays in the note, also where `uninstall` by ssh found nothing.
- **A server that got another address under its old name looks like a second one.** The commands say "if it still runs" of the one before, and `--gone` has this computer forget it. A name that somebody gave with `--address` stays with the word for ssh where both lead to the new number.
- **An order goes by its name as long as it is open.** Who corrects where that leads goes on with the same order, and reads to which number it led before: a server can run there.
- **This Mac is no server** ("The Mac at home as the relay"). It is known by `here` in the note and never by a number: an order whose name led to the home is still a server's, no ssh is asked about it, and the one command that ends it is `uninstall --here`.

Which relay a phone finds is another question. It looks the name up today, so there the commands do the same: at one port of one place there is one relay, whatever it is called.

#### Where it stands

`app.json` is strict: a monadd that does not know a field refuses the whole file, and then no phone gets in. So the old place is no field of it. It stands in `~/.monad/relay-before.json`, with the present one that it was written for, and counts only while `app.json` still names that. Two files cannot be written at once, so the file is a list: while `app.json` is being written it has one entry for the relay that stood there and one for the next, and a stop in between loses neither.
Where nobody can read it, monadd says so once in its log, and the line that it has goes on. The next start calls the present one alone, because nobody can say which the other was. A monadd from before this leaves the file alone and calls the present relay,
which is what it always did; the newer one calls both again. If somebody named another relay in between, the old file counts for nothing. That older monadd is recognised by the list of devices, which has no `relays` from it. The commands then refuse to change the server while a phone is paired, before anything is done there, because that monadd would drop the old line.

#### Two addresses of one relay

A relay keeps one line for a computer, the last that came. With two names of the same relay the two lines would push each other out for ever. So a line whose address leads to where the other one stands already counts as standing and waits until that one ends.

#### A relay on this computer

This is about a relay that somebody runs here by hand. Of one that `install --here` made monadd knows the address ("monadd's side", below). Where nobody is at the address, monadd looks for the relay at the same port of this computer, because a router may not lead back in. With two relays at one port that is a guess, and a wrong one is bad: the line to a server that does not answer yet would push out the one that stands here, pass for standing, and every phone would hear of the server alone.
So a line takes the relay here only when it can be its own:

- **The other line stands elsewhere:** monadd asks the relay here as a phone would. Only when that says that this computer is not there is it another relay than the other line's.
- **The other line stands here:** it is that one's.
- **Neither stands:** it belongs to the one that was found here last (`here` in `relay-before.json`), and otherwise to the present one. Both lines begin at once when monadd starts, so that a relay that answers at its address is known by then.

**A line that found its relay here goes on trying the address,** at most a minute apart, and moves there when somebody answers. A server that was away for a moment is found again that way.

Where the old one was found here before the new one was named at the same port, nobody can tell whose the relay here is. The old line keeps it, so no phone is lost, and the list says what to do in each case.

### What gets worse

- **The old relay goes on seeing** when phone and computer talk, and from which addresses, until the person ends it. It is said where he decides, before the yes and at the end.
- **The old server stays open to everybody** for as long as its relay runs, and costs what it costs. The commands say how to take the relay off, or that the server is to be deleted at the provider.
- **Two kept connections** instead of one, with a sign of life every 30 seconds on each.
- **A person can forget it.** Each `monad device list` says it again, and nothing else does.
- **Another port of the same server** still loses a phone that is out.
- **Whoever answers at the old address can keep phones out of the new relay.** The computer signs the relay's number and not the relay's address, so he can hand a number of the new relay to the computer, take its line there with the answer, and do it again each time. He can read nothing and answer nothing: the TLS and the keys of the phone and the computer are not his.
  As long as the old relay is the person's own, that is nobody. It becomes somebody when the server is given back and the line to it stays, so the commands and the README say to end it then. To bind the proof would change what computer and relay say to each other, each relay would have to know by which addresses it is called, and the relays that run already would let nobody in.
- **A phone that does not get through the new one has given up the old one,** and finds it again only after the person went back and opened the app at home or with Tailscale on.
- **A server that is gone before the next one is there** helps no phone that is out. It is said before the yes.

### What the app should do later

- Keep each relay that `ways` names, and try them in that order. Give one up only when an answer that came through another one does not name it any more. Then a try that fails costs nothing.
- Ask for the computer's ways again while its settings are open, also when it knows a relay. Then nobody has to leave the app and open it again.

Until then the computer's side says what to do, and nothing in `ways` has to change for it.

### Considered

- **End the old line by itself** after some days, or when every phone came through the new one: the one phone that it is for is the one that was away for that long, and the second never happens with Tailscale on.
- **A field in `app.json`:** see "Where it stands".
- **Any number of relays:** nobody asked for it, and the app has one place.
- **The old one ends when every phone has heard:** heard is what monadd sent, and not that the phone gets there. The person tries it once, and then ends it.

### Tests

- `apps/daemon/test/app-relay-moves.test.ts`: two real relays on loopback and a made-up phone. Who hears what in which order, each row of the table, a phone that knew only the old one, a flood at one beside a phone at the other, a dead old relay, a removed phone on both, a start with both, an old file and one that nobody can read, two addresses of one relay, a relay on this computer at the port of both, and a request from before somebody else's change.
- `apps/cli/test/relay-moves.test.ts`: every command against a real monadd, with made-up servers whose relays are real ones, and with relays that were put in by hand. What is said while one of the two does not answer, before the yes and behind it.
- `apps/cli/test/relay-order-moves.test.ts`: the same with servers that were ordered, the new one, the old one and both. An order as the third, one whose old server was deleted, what somebody changes between the question and the relay's first answer, an order that is open beside two relays, and the end of each of them while the other one stays.
- `apps/cli/test/relay-names.test.ts`: a name that leads to another server by now, from each kind of server to each other kind, with a note that says where it led and with one that does not, and each command that is printed for the old one. Both servers are on loopback, at another number each.
- `apps/cli/test/relay-meanwhile.test.ts`: what another window noted or ended while a command asked, also with a monadd that can call one relay only and compares nothing. It is made up: no test runs an older monadd.
- `packages/engine/test/relay-before.test.ts` and `devices.test.ts`: the file, with a stop between its writes, and what is kept of a phone. `apps/daemon/test/relay-line.test.ts`: two lines to one relay, and whose a relay on this computer is.

## Pairing at home

Date: 2026-12-30
Status: accepted. The computer's side is built, and the app reads the new code. No iPhone has tried it.

### Question

How is a computer paired that has no Tailscale, by a person who has no account anywhere? The two ways above are for phones that are paired already, and the code of a pairing led to Tailscale's address and to nothing else.

### Decision

**The code has the computer's home addresses in it, and the phone pairs through the door for the home network.** The six digits, the proof on both sides, the four digits and the person's yes stay as record 0014 has them, to the byte.

```
monad-pair://v3?u=<address>&p=<pairing id>&s=<secret>&m=<machine id>&k=<sign key>&a=<agree key>&h=<address>[,<address>[,<address>]]:<port>
```

It is the link of record 0014 with one more field. `h` has one to three IPv4 addresses of the networks from which the door takes connections, each once, and the door's port. A public address, a name, a fourth address or a second spelling makes
it no link, on both sides. `packages/protocol/src/pairing-examples.json` has such links, wrong ones and a whole pairing, for the app's tests.

**`u` of a v3 link ends in `.ts.net`, as in record 0014, or is `https://monad.invalid:7443` to the letter,** port included. The app refuses every other one, so that a code leads nobody into the internet, and connects to the first kind only. It also refuses a home address of 127.0.0.0/8,
which is the phone itself. Only a Debug build takes others, for test mode. monadd outside test mode makes none, but its own parser takes them, because its tests need such ones: they are the `testModeLinks` of the examples.

| Tailscale (`monad device expose`) | Door for the home network | The code | The link to copy |
|---|---|---|---|
| published | shut | v2 | the same |
| published | open | v3, with Tailscale's address in `u` | v2, the same pairing without `h` |
| none, or withdrawn | open | v3, with `https://monad.invalid:7443` in `u` | none |
| none, or withdrawn | shut | none: 409 `no_address` | |

- **An app that knows only v2 loses nothing** where the door is shut, and where it is open it takes the link. It says of the new code that it is not one of monad's, so the terminal says beside each such code that it needs a newer app, and what to do without.
- **Only a camera may take a v3 link.** The app refuses a pasted one, and one that another app opens. A code on the computer's screen is in front of the person. A text can come from anybody, and with this one a stranger would only have to be in
  the same network, where v2 needs a place in the tailnet. So `monad device pair` never prints it as text.
- **The same pairing can have two texts now.** The app remembers a code that ended (record 0014, "Pairing"), and goes by the pairing's id in it, not by the text.
- **monadd says so when no phone could come:** 503 `home_unavailable` with the reason, a port that is taken or a computer that is in no private network now. That pairing is over at once, so the next try is not told that one is open.
- **With more than three addresses** the one goes first with which the computer calls others. It asks its own system for the way to an address that is nobody's (192.0.2.1), and nothing is sent. That can be a VPN's, or none, so those of 172.16.0.0/12 go last:
  most of them are of networks that only programs of the computer are in, such as Docker's and WSL's. This is a guess, so what the code has no room for is in the answer (`leftOut`), and the terminal names it and says what to do.
- The name in `.local` is not in the code, because anybody in the network can answer for it. The phone hears it with the ways once it is paired.
- `expose --home` and `expose --relay` need no address of Tailscale's any more. Nobody pairs through the relay, but it can be on before, and says then what a pairing needs.
- **Each command says what it leaves.** `monad device expose` says that a paired phone hears of the new address and needs no new pairing: a second one would be a second phone in the list, without what the computer allowed the first. `monad device unexpose` ends Tailscale's way alone, so it names
  the door for the home network and the relay when they are on, also on a computer that never had Tailscale.

#### What a phone signs

The fourth line of every text that a phone signs or seals is the computer's address (record 0014). Without Tailscale there is none, so `https://monad.invalid:7443` stands there: a name that nobody can ever have (RFC 2606). It is one for all computers, because the computer's id is a line
of its own.

**monadd keeps with each phone the address of its code, and checks its requests with that one, on every way.** The study had it otherwise: a proof was to fit either of two addresses. This is less, because each request has one text that it can fit, and it closes two gaps:

- A computer that gets Tailscale later keeps the phones that paired without it, and one that loses it, or gets another name there, keeps those that paired with the old one. Before, a change of the address in `app.json` shut out every phone, at home too.
- A phone hears of Tailscale's address when it is not the one that it signs: one more entry in `ways`, `{"kind":"tailnet","host":"<name>.ts.net","port":7443}`. There it finds the ordinary certificate of `tailscale serve`, which its system checks, and signs the address of its code as everywhere.
  An app that does not know the kind leaves it out.

A phone that an older monadd paired has no address in its row. It is checked with the one of `app.json`, as before, and the row gets that with the first request that it proves. Not earlier: the computer can have got another name in Tailscale before the update, which this phone does not
sign, and in its row that one would shut it out for good. Until that request it is as it was: a change in `app.json` shuts it out for as long as it lasts.

#### The login

On Tailscale's way `tailscale serve` says which account a request comes from, and a phone is refused there with another one than at its pairing. **A phone that paired at home has none, and none is compared for it, also when the computer has Tailscale later.** It does not get one then either:

- **It is not shut out for no reason.** Whoever can write that header is any program on the computer. If the first login that comes were kept, such a program could come first, and the phone would be refused on that way for good.
- **The check is not weaker for the others.** What a row has is compared as before, and nothing takes it out of a row. A phone cannot get rid of its login by coming over another way: only a new pairing makes a row, with the person at the computer.
- **What the phone without one can do more is little.** It has to prove both its keys as every other, and the filter still wants the header there exactly once, so a tagged device and Funnel stay out. The login would only stop somebody who has the phone's keys and
  sits in another account of the same tailnet. The keys do not leave the phone, and the same phone comes through the door at home without a login anyway.

Who wants the login for such a phone pairs it anew with the link of Tailscale's way.

#### What the app does with it

The app greets all addresses at home at once, and Tailscale a second later where the code has a name there, or at once when nobody at home is left who could say yes. A greeting says nothing of the pairing. At home the first one who shows the key of the code is asked, and the connection that takes the question compares the key once more, so nobody else there gets a byte of it. Through Tailscale the system checks the name and its certificate, as with the link to copy, and what goes there is sealed to the key of the code. In no private network nobody at home is greeted, and nobody is ever asked through a relay.

The screen names whoever answered: at home the address, and what the code calls the computer stands below it as a name that was not checked, because only Tailscale's certificate shows that a name is true. Until somebody has answered it names every place that the code leads to.

The code on the screen and the link to copy are one pairing by its id. Where they differ in more than the addresses at home, one of the two was changed and the code is over, unless this phone had confirmed it already. An unsigned 401, 403 or 429 from whoever showed the key says that the computer does not take the code any more, and ends it.

Once it is paired the phone keeps where it found the computer, and takes no list of `ways` that leaves none, because it could never hear a better one.

#### Attacks

| Who | What he gets | Where it is tried |
|---|---|---|
| is in the network, sees the code over the shoulder and is first | He takes the pairing. The phone hears `pairing_used`, signed, and the digits that would fit are on no screen but his. A guess has three tries, and he has no device | `app-pair-at-home.test.ts` |
| the same, but later than the phone | `pairing_used`, and for the rest of the pairing an unsigned 401 | the same |
| answers in the computer's place, at its address (ARP, a second router) | Nothing: the certificate has another key than the code, and the phone says nothing before it has compared it | the same, and for the app `ways-examples.json` |
| changes only the addresses in the code | The same: the phone comes to him and says nothing. With a public address it is no link | the same, `pairing-examples.json` |
| puts his keys into the code too | The phone talks to him, and he can pair a phone of his own with the computer meanwhile. The keys are in the digits, so those on the phone do not fit at the computer, and the four that the person types from the computer do not fit on the phone | the same |
| passes everything on | Lengths and times. Neither the secret nor whose pairing it is | the same |
| puts a server of his in the internet into `u` | The app refuses the code | for the app, `aReleaseTakesNoneOfTheTestLinks` in `PairingExamplesTests.swift` and `aReleaseSaysThatACodeLeadsAway` in `PairingFlowTests.swift`, with the `testModeLinks` of `pairing-examples.json` |
| changes `u` otherwise, or signs Tailscale's address for a code without it, or the other way round | `pairing_invalid`, unsigned. The body does not open, so it counts for no wrong secret, and the pairing goes on for the right phone | the same |
| sends the code to a phone with an app that knows only v2 | That app takes it for no code of monad's. There is no request of v2 that would fit, because what is signed has another address | the same |
| sends a v3 link in a message | The app does not take it from a text | for the app, `aCodeOfTheScreenIsNotTakenFromAText` in `PairingFlowTests.swift` and `testTheCodeOfTheScreenIsNotPasted` in `DemoTests.swift` |
| was paired and is removed | `device_revoked`, signed, and nothing more. The code that he came with is worth nothing, and for a new one he needs the person at the computer | the same |
| comes over the relay with a code that he saw | Nothing, also behind the request of a phone that the relay's door knows | `app-relay.test.ts` |

### What gets worse

- **A code on the screen is worth more to somebody in the same network** than one of Tailscale's way was, because he needs no place in the tailnet. He can take it and so be in the way. He gets no further.
- **It works only where the phone reaches the computer.** Many guest networks keep their devices apart, and the computer's firewall can be in the way. The terminal says where the phone has to be and names the firewall.
- **A phone that paired at home finds the computer only there**, until the computer has a relay or Tailscale and the phone was at home once more to hear of it.
- **An older monadd** knows nothing of the constant address and shuts out a phone that paired without Tailscale. MEASURED with the last one before this pairing: its door for the home network is open as before, and each request of such a phone gets an unsigned refusal, also when the computer has an
  address of Tailscale's. It opens no pairing without that address. With it the phone can pair anew there, and under the newer monadd its first pairing holds again. A monadd from before the door takes no `app.json` with `home` in it at all.

### Measured

Bun 1.3.14. The longest code, with a host of 60 characters and three addresses, has 65 modules on a side and 73 columns with its margin, so a window of 80 columns holds it. With one address and a short host it is as large as the link of before. The question for the way to 192.0.2.1 took
some 10 ms on macOS. In a Linux container without a network it says 0.0.0.0, and then there is none to go first.

### Considered

- **The computer's address at home in the signed texts:** it changes with the network, and the phone with it.
- **A proof that may fit either address:** see "What a phone signs".
- **The first login that comes, kept:** see "The login".
- **Pairing through the relay:** whoever saw a code could then take it from anywhere, and the person would have two things to set up before the first phone.
- **A phone that looks around in the network** (Bonjour) in place of a code with addresses: whoever is there could answer, and the code has to be read for the keys anyway.

### Tests

- `apps/daemon/test/app-pair-at-home.test.ts`: which code there is when, a phone that paired without Tailscale while the computer gets it, loses it or gets another name there, the login, a phone of an older monadd, and the attacks of the table.
- `apps/daemon/test/app-pairing-examples.test.ts` plays `pairing-examples.json` against a real monadd that has no address. `packages/protocol/test/app-proof.test.ts` has its links and texts.
- `apps/cli/test/device-pair.test.ts`: what the terminal shows for each code, in windows too narrow and too low, what it says where there is none, and of addresses that are not in it. `device-expose.test.ts` and `device-relay.test.ts` have what the other commands say next.
- `apps/daemon/test/direct-door.test.ts`: which addresses are in the code, in which order.
- The app: `PairingExamplesTests`, `PairingTransportTests`, `PairingLineAtHomeTests`, `PairingFlowTests`, `PairingModelTests` and `WaysModelTests` in `ios/MonadKit/Tests`, and three tests of the screens in `ios/UITests/DemoTests.swift`.
- Every test stays on 127.0.0.1. Not tried: an iPhone, a real network at home, a firewall, a computer in more than three networks, and Windows but by CI.

## A server without ssh

Date: 2027-01-01
Status: accepted. Built on the computer's side, and the app needs nothing new for it. Not tried at a provider yet.

### Question

The one command above needs somebody who can sign in to a server. Who has never rented one stands before a key or a password, a question of ssh's about a fingerprint, and a terminal that shows no password. Can a server become the relay without any of that?

### Decision

**A start script in the order.** Most providers of small servers have a field for a script that the server runs once, as root, when it starts for the first time. `monad relay install --paste` prints one, and `monad relay install` without a word leads through the order: account, form, script, order, address. Then it waits for the relay and goes on as after the ssh way.

#### The script

- **It is the script that ssh runs,** with the word `start` in place of `install`. That finds the port itself, gets curl by `apt` where there is nothing to fetch with, and then calls `install`. So the folder, the unit, the sums of Bun, the rule in `ufw` and the way back are the same lines, and every other command takes that relay for monad's own. Which port is taken stands there alone too: the look for the ssh way asks the same lines.
- **It is packed, without its comments,** because some providers take no more than 16 KB in that field. That makes about 14 KB. `install --show` prints the whole with its comments. What the script writes on the server is the same to the letter. The packing also shows a script that did not arrive whole: then it does nothing and says so.
- **No secret is in it.** It has the names of the computers, which open nothing. A provider can keep such a script, and whoever may look at the server there can read it. So nothing else could ever go in there.
- **Not every provider runs it the same way.** Most leave it to cloud-init, which runs it at the first start and keeps what it says in `/var/log/cloud-init-output.log`. Some have a program of their own for a field "Startup script", which can run it at every start and write into the system's log. Every start makes the same relay then, and its lines break for some seconds, as after any restart. One that was taken off by ssh would come back, so `uninstall` says to take the script away at the provider first. The README has what the providers' pages said of their field on 2027-01-01. Nobody has filled one in yet.
- **Nobody watches it.** So it asks nothing, takes no input, and needs nothing of its environment. Just after a server's start `apt` can be at work and names may not be found yet. Those steps are tried 30 times, ten seconds apart, and everything else once. Each error goes to where cloud-init keeps what a script says, `/var/log/cloud-init-output.log`, and the last line there says what to do: to order another server only where this one is new and has no relay that goes on. A firewall that is not `ufw` stays as it is here too. Over ssh the plan names it before the yes, and here only the log can: it says so at the end, with what to run.

#### The conversation

- **It asks whether there is a server with ssh first,** because that way shows more and can do more later.
- **It recommends nobody.** The README has a table with the day on which it was read, and the command names no provider.
- **The script comes before the order,** and that is said at each step that it is about: it is the mistake that nothing can mend afterwards.
- **The way into the form is the person's to choose,** because monad cannot know where the form is. Who sits at a phone with a terminal has another clipboard than the computer. There monad asks the terminal to take it (OSC 52, in tmux by tmux's own command). No terminal says whether it did, so monad says that it cannot know, and how the two ends of the script look. The last way is a file or the text itself.
- **It waits for a relay that answers** at each port that the script could have taken, for ten minutes. When none does it says what to look at, the most likely first. A relay that does not know this computer is not taken for its own. Without a phone monadd calls nobody, so then the command itself proves at the relay who it is, once.
- **The address is noted before the wait,** in `relay.json` beside the relay that monadd calls now. So a second order that fails does not lose the first relay, and the same command goes on after Ctrl-C.
- **One order is noted at a time, and none is forgotten without a word,** because that server costs something. Who says no to going on with it reads how it ends. Another order takes its place only behind a question that says so, also where the person said no to the first one already, and the way back to a server that is noted as a relay leaves it alone.
- **A server is known by its numbers,** and not by how it is written ("Which server it is"). The end of an install advises a name of the person's own for a server that is a number so far. Who gives it one is not told that the same server was left behind and is to be deleted. What becomes of the relay from before is said, and asked, when the address is there: only then it is known whether that is another one. Who orders a new server reads it before the order, which costs something.
- **The new server becomes the relay beside the one from before,** and not in its place, so a phone that is out is not lost ("When the relay moves"). Whether the running monadd can call two is found out before the order.
- Without a terminal nothing is asked and nothing is changed: it says what to run.

### What gets worse

- **monad cannot look at that server.** No update, no second computer later and no uninstall without ssh. The commands say so and what to do instead: names in the script from the start (`--allow`), a new server, and at the end to delete it and run `uninstall --gone`.
- **A failure is only seen as silence.** The reason is in a log that the person has to open in the provider's console.
- **The script belongs to the day of the order.** Nobody renews the relay or Bun there.

### Considered

- **The provider's own interface, with a key from the person:** a key that can order servers is worth more than the relay, and each provider would be one more thing to build.
- **A short script that fetches the rest from a web page:** the person could not see what runs there, and somebody would have to keep that page.
- **To have the server call the computer when it is ready:** the computer cannot be called, which is why there is a relay at all.
- **A copy of the script in shorter words:** two sets of rules, of which one would be wrong one day.

### Tests

- `apps/cli/test/relay-paste.test.ts`: the script as a new server starts it, on the made-up server of the tests above, with no environment and closed input, with every sh that is there. What it makes is compared with what ssh makes. Twice; the second port; no name at first, and never; no curl; another system; another firewall; a relay, another run or something of somebody else's that is there already; cut off or changed. How long it is. And the clipboards, with made-up programs: no test touches a real one.
- `apps/cli/test/relay-order.test.ts`: the conversation with a made-up terminal and a real relay on loopback, each way through it and each way out of it, and each again with a relay that is there already, by its address and by another name of its server. The same with the real program, a real terminal and a real monadd, with Ctrl-C while it waits. `relay-ordered.test.ts`: then `status`, `allow` and `uninstall` without ssh, and with it after all.
- `apps/cli/test/relay-on-runner.ts`: the compiled monad prints the script, GitHub's machine runs it as root with an empty environment, twice and with a limit of time, and the command finds the relay by the address alone.
- By hand in containers without a network, Debian 12 and Ubuntu 24.04, with their own sh and tools and Bun for Linux. In a terminal of the test's own, tmux 3.6 sent the whole script on by its own command, and kept it when a program in it wrote the same by itself. Not tried: a provider's form, and the terminals of phones.

## The Mac at home as the relay

Date: 2027-01-01
Status: accepted. Built on the computer's side, and the app needs nothing new for it. Not tried with a router, with a real restart or with an iPhone.

### Question

Every way above needs a server, and somebody who pays for it. The relay is a small program that runs on any computer. Can the Mac that is always on at home be it, for somebody who does not know what a router is, and what does he give up for that?

### Decision

**`monad relay install --here` makes this Mac the relay.** It is the fourth choice of `monad relay install` too, where that runs on a Mac. It asks the router for the home's address, says what it would do, asks, has launchd run the relay, and says how the
one port is opened by hand. Once the person says that it is open, monadd is told of the relay, and by that the phones. `status`, `allow <name>` and `uninstall --here` go with it. A server stays the first advice: the home's address is told to nobody then, no router has to let anything in, and it goes on when the Mac sleeps.

#### The job

- **A LaunchAgent of its own, `sh.monad.relay`,** by the same code as monadd's own start (`launchd.ts`, record 0022), with its label as the one difference. So what is done to one never touches the other: `monad daemon stop`, `install` and `uninstall` leave the relay running, and `uninstall --here` leaves monadd.
- **It runs the monad that installed it,** by its real path and not by a link. Where that file is replaced, the relay goes on as the old one until it is started anew: `monad relay status` compares the file that it runs from with the one at the path, and says so. Where the file is gone, as when monad was moved, it says that too. Running the command again helps in both cases.
- **It starts again after every end,** ten seconds after its last start at the earliest. A port that somebody took meanwhile is such an end: the reason is in its log, and `status` shows the last line of that. Only where the program is gone launchd leaves it, by `KeepAlive` with `PathState`.
- **Only the usual monad of the account can have it,** as with monadd's own start, and only a compiled one.
- **Its log is one file,** `~/.monad/relay.log`, for its person alone: when the relay started, and "is here" and "is gone" for each computer. No address of anybody is in it. launchd opens that file and hands it over, and the relay empties it once it is larger than 1 MiB. That is all that it changes on the disk. Where the sandbox does not start the relay, as when a later macOS refuses its rules, each try leaves a line there and the relay never runs. So one line of `sh` in front of the sandbox empties the log too, before each start. Who broke into the relay can write there without an end, so launchd sets a limit of 2 MiB for it (`FileSize`), and `status` shows its last line without control characters, and not more than 400 letters of it. That limit alone would not do: in a file that is opened for appending macOS lets the first write of each opening pass, and launchd opens the log anew for each try. MEASURED.
- **It has nothing of the person's in its environment but `HOME`.** launchd gives every job what somebody set for all programs with `launchctl setenv`, and people do that with keys. So `env -i` stands in front of it. The `sh` behind that adds only the folder in which it runs and how deep it is (`PWD`, `SHLVL`).
- **Before anything is changed the port is tried.** A program that has it keeps it, also where that is a relay that somebody started by hand. Where a later step fails, the job and the rules from before are back, and the relay from before runs again. Once begun, this runs to its end, also with Ctrl-C, a window that is closed or an SSH connection that breaks off: between two relays there is a moment with none.
- **What launchd has counts, and not what launchctl says.** launchctl also says no where launchd is only slow. So monad looks for ten seconds whether the job is gone there. Where launchd keeps it, the relay goes on with what it was started with: then nothing of it is taken away, `uninstall --here` ends with an error, and the sentence says that everybody can still knock there.
- **The port has the last word.** launchctl also finds no job where it cannot look, or looks at the jobs of another user, as with `sudo`. So nobody says that the relay ended while one answers at its port, and root is sent away before anything is asked. And a job that launchd has without a file, because somebody took that away, is seen by `status` and ended by `uninstall --here` as well.
- **To end it needs nothing else of monad.** Everybody can talk to it, so `uninstall --here` works with a monadd that does not start and with a note that nobody can read. What monadd calls is changed then by the same command, once monadd runs.
- **Two commands at once wait for each other,** by a lock of SQLite's on `~/.monad/relay-here.lock`, as the starts of opencode do. That empty file stays: who waits for a turn has it open.

#### When the phones are told

**Only once the person has said that the port is open in his router.** monadd names a present relay first, and the app keeps the first one alone. So a phone that hears of this Mac too early gives up a server that works for a port that is still closed. Therefore the relay starts after the yes, the steps for the router follow, and then the command waits for Enter. Until then the relay from before goes on alone.

- Only Enter alone and a yes say that it is open: the question before it takes a no, so somebody can type one here too.
- Ctrl-C there, or any other word, leaves it for later: the relay runs by then and is open to everybody, so the command says that, how to go on and how to take it away. Every later run and `status` show the steps again until the person has said it. Who takes a server after all hears each time that this one goes on, and how to end it.
- `relay-here.json` has both: under `next` the address that phones are to be told, from the moment that the relay runs, and under `relay` the one that they are told, once he has said it. So the plain `monad relay install --here` goes on with what he had named, also where the router says nothing, and then says too what to run on the other computers that have a line. Where monadd does not take the address after all, `relay` is again what it was. `status` tells of the phones only what monadd calls.
- **Another port is asked for while the relay goes on at the one that the phones know.** It moves only once the person has said that the new one is open, so Ctrl-C there changes nothing, and nobody is cut off while he is at his router's page. Whether the new port is free is looked at before he opens it. Where monadd does not take the new address, the relay goes back. After the move the old port is to be closed. A phone that is out while it moves hears of the new port only at home or with Tailscale on, which is said before the yes: one relay has one port.
- Without a terminal nobody can press Enter, and `--yes` counts as that word too. The command says so, and the help.
- Where a phone has come through the relay since then, the port is shown to be open. Then another run renews the relay and is short: no steps, no proof and no waiting. `relay-here.json` has for that since when the port is open (`openedAt`), and that a phone came in (`isTried`), which also holds once the home has another address: the port in the router is the same. Both go with the relay: after an uninstall the port is to be closed.
- Who went back to another relay without that may have done so because no phone came in here. So the next run asks for the port again.

#### The sandbox

On a server the relay has a user of its own who owns nothing. Here it runs in the person's account, with everything of theirs around it, and everybody in the internet can talk to it. So it runs in Apple's sandbox (`sandbox-exec`), with a profile of its own that denies everything and then allows:

- to read what a program needs to start: the system's libraries, ICU's tables, the clock's zone, and monad itself;
- to ask the system which processor and which macOS this is, and for this Mac's own addresses in its networks;
- to start that one program, once;
- to listen on its own TCP port, and to take what comes in there.

It can read no file of the person's, not even see that one is there. It can write nothing but the log that is open already, start no program, signal none, look no name up, call nobody and listen on no other port. It can read nothing of the person's other programs, not which ones they are and not what they were started with, and it sees no connection but its own. A test has a program in exactly the profile and command line of the installed job try each of these, and then once more without the sandbox, where each of them works.

**To deny everything is not enough for that.** Some things stay open until they are denied by name: to list the programs that run, to ask each of them by which name it is signed (`process-info-codesignature`, which `process-info*` does not cover), to see whether a file is there, and the serial number of the Mac. And what the system says by `sysctl` is allowed value by value, because Bun does not start without some of it. By others a program reads the environment of every other one of the same person, so also the keys of AI providers that monadd has in its own, and it could send them out over the connection on which its master came in. MEASURED, with a made-up key.

**No sandbox, no relay.** Apple calls `sandbox-exec` outdated for years now, and has shipped it all the same. Where it is missing or refuses the profile, the command finds that out with a first start of monad in it, installs nothing, and says that a small server is the other way.

Measured on macOS 27.2.1 with a compiled monad of Bun 1.3.14: without the folder `/`, without ICU's tables and without the values of the processor it does not start at all. Where it may see that the clock's zone is there and not read it, it dies with a trap, and where it may not see that `/etc/localtime` is there its log is in UTC. In a folder that it cannot read it does not start either, so the job starts in `/`.
Without the list of this Mac's addresses the relay does not listen. What stays open in this one all the same: the number that macOS gives a Mac (`gethostuuid`), the names of its disks and of what is plugged in, the login name of its person, and which numbers of processes are taken, without a word about whose they are.

#### The router

- **macOS asks it, and monad never talks to it.** `dns-sd -X` alone asks for the address and changes nothing there. That is said before, and it ends after ten seconds. Many routers do not answer.
- **What the address means decides how it goes on.** One of the home's own is taken. One from 100.64 to 100.127 is shared among many homes by the provider, and no port can be opened there: an address of one's own or a server. One of a home network, or macOS's word "Double NAT", is most likely a second router in front, and both ways out of that are said. Where there is no answer the person reads the address at the router and names it with `--address`. What he names there is judged in the same way, because a router's page can show an address that no phone finds.
- **The port is opened by hand,** outside and inside the same number, for TCP, to this Mac, with its address and its name at home, and after that address was made a fixed one. With two routers it is opened in both: the first one knows only the second. Outside and inside are one number, because monadd tells phones and looks for the relay at the same one.
- **Nobody is told to switch on UPnP,** or what routers call independent port sharing: with that every program in the home can open ports.
- **Nothing claims that the port is open.** From inside that cannot be seen. Where the home's own address leads back to the relay from here, that says only that the router does so from inside. The phone is the proof: open monad at home until it has heard of the relay, switch Wi-Fi and Tailscale off, open it again. In a terminal the command waits for that, because monadd notes when a phone came through a relay. Ctrl-C ends the waiting alone, and then it says what to look at, the most likely first.

#### The address

A number works until the provider gives the home another one. That is said until a phone came through. `status` and the command, run again, compare it with what the router says. Where the router says nothing, or only the address at a router in front of it, monad cannot know: then both say so, and the person names the new number with `--address`. `--address <name>` takes a name that the router keeps, and that stays until another one is named.

**A new address takes the place of the old one, without the two lines of a relay that moves.** Two lines are there so that a phone that knows only the old place still finds somebody there ("When the relay moves"). Here nobody comes through the old address any more: it is somebody else's home now. A line to it would save no phone, would have monadd
call a stranger's address, and would push out a server from before that a phone may still need. A phone that is out finds the computer again once monadd was told the new address and the phone was at home or in the tailnet after that. It is said before the yes. Other computers of the person know the relay by its address too, so the command and `status` say what to run there. Between a server and this Mac there are two lines as between two servers, and with two servers this Mac can be each of the three. This Mac is on no server. So a word to delete an old one leaves open only whether it is that of another relay that monadd calls too, also of one that somebody named by hand: a server can have got another address, and one that is deleted does not come back.

**The name of the home can be led to a server, and back.** With two servers the numbers say which of them a name means. With this Mac the home's number can change as well, and for as long as an hour this computer hears nothing of a name that was led elsewhere. So:

- **Whose the name is now.** `install` with a name that leads to the home says that no server is there, and changes nothing. Where the name leads to another number than the noted ones, and no server was seen at that, monad asks the router whether it is the home's, also where phones know this Mac by its number: the home can have got another one. Where the router does not say it, and phones know this Mac by that very name, the person reads before the yes that it can be so. By ssh somebody can also have a server at home, so there this counts only for the port that this Mac has.
- **At the same port the address is the same.** It goes from the one to the other, with the line, and the one from before is left. Before monadd is told, `relay-here.json` says whose the address is. Where monadd gets no line then, or somebody ends the command while it waits for that, the address is given back and monadd calls the one from before again. A monadd from before the two relays does not read that file and keeps a line that stands, so the command has it let go of the relay from before first. What ends the one that is left ends no line to the other.
- **A phone that came through the one shows nothing of the other.** monadd notes by the address when a phone came. So the commands count it for this Mac only since the person said that the port is open, and for a server that took the address of this Mac only since then.
- **At another port no phone finds the one from before,** because the name leads to one place. So that one is called no more, and an older relay keeps its place. A home that got another number takes its name along, and that is no name that was led away: the router is asked there too.
- **A name that is still to be led here** does not make this Mac and the server to which it leads one relay. Where the home is say the router and the numbers that were noted when the relay was here, and never the name. So both are called, and the server's number is not noted as one of this Mac. Otherwise that server would be refused as this home later.
- **`install --here` without an address** does not go on with a name that is a server's by now, or every phone would be led to that server. It is so too where phones know that server by its number alone. It takes the number that the router says, or has the person name one. But a name that was never here, and that no server has as its address, is one that the person gave and is still to be led here: it stays, and the command says that no phone finds this Mac by it until then. The note of this Mac has the number to which its name led, and for such a name it has none.

#### monadd's side

`~/.monad/relay-here.json` has under `relay` the address by which phones know the relay on this computer (`packages/engine/src/relay-here.ts`). For that one monadd calls 127.0.0.1 first, and waits for no router that does not lead back in. The address itself is tried only where nobody answers here. `here` is then how it has to be, and the words say that the line stands.

Where the address went to a server, or came from one, nothing else shows that the line stands at the wrong relay. So each request to call a relay, also the same one again, has monadd read that file anew, let go of a line whose relay is the other one by now, and call at once.

The address of this Mac and that of a server can lead to one place at one port, as while the name of the home leads to the server. Whether the two lines have one relay ("Two addresses of one relay") monadd then asks the relay itself, as a phone would: one that says that this computer is not there is another one than the other line's. One that is away for a moment says nothing, and that is no sign that the two are one. Where the file says that the one is the job here and the other a server, they are two. Where it does not say so, the line counts as standing for now and monadd asks again, after the same waits as for a relay that does not answer.

Another address at the same port can be this Mac too, for instance one that somebody named by hand with `monad device expose --relay`. So monadd looks for such a relay here as well, where it does not answer at its address. Only a server at that port must not be taken for this Mac, and nothing shows that while the server is silent. Therefore the commands note under `servers` each one that they know there: the one that monadd is told of, and all in the note of the relays, also those that were there before this Mac. Where one has what was the address of this Mac, `since` says from when on. One whose relay has ended goes from that list with the next command that writes the file. monadd takes the file only where nobody else on this computer can have written it, as its other files, and where it says of itself that it is this one: `app.json` has the address of a relay too, and somebody who can write the folder could put that in its place. Without the file the relay here is looked for as any other one, which can look like a fault of the router. So monadd's log says once why it does not count, `install --here`, `status` and `uninstall --here` say it too, and the last one names the lines that monadd keeps to a relay at that port of which nobody knows whose it is. The commands take the note of the relays (`relay.json`) only so too: what it has of this Mac goes into this file, and whom it names as a server ssh calls.

The same yes switches on the door for the home network, because a phone at home often cannot call the home's own address either. `uninstall --here` leaves it as it is.

#### Other computers of the person

`monad relay allow <name>` lets one more use this relay, and there `monad device expose --relay <address>` has its monadd call it. That one knows the relay only by the home's address. While it is at home, it has a line only where the router leads a call from inside back in, and many do not. So this helps a MacBook that is out, and a PC at home only with such a router. The command says which of the two it sees from here. To tell the other computer an address at home as well needs a place for it in its settings, and is not built.

### What a stranger can do

From the first second everybody in the home network can knock at the port, and from the moment that the router lets it in everybody in the internet.

- He can keep phones out, by taking the places of those who wait, or by filling the line of the house. The limits of the relay ("What a stranger gets") are the same here.
- Who asks it in the relay's own words learns that it is one of monad's: it answers a computer that wants a line with a number to sign, and a phone that names a computer that is not there with a refusal. He learns nothing more: not whose it is, and whether a computer is there only if he has its name, which nobody guesses. To anything else it says nothing.
- He can read and change nothing of what passes, and he gets no further than the relay. monadd's own listeners stay as they are, and the router never gets their ports: not 7331, not 7332, and not 7333.
- Who finds a hole in Bun's sockets or in the relay is in the sandbox then, and can do there what the relay can: look at which computers and addresses talk, hold back, and cut, and fill the relay's own log up to its limit. Of the Mac he learns what is named under "The sandbox" and no more: no file, not which programs run, and no key.

### What gets worse

- **The phones are told the address of the home,** and whoever runs the network that a phone is in sees it called.
- **It works only while the Mac runs, is awake, and its person is signed in.** A LaunchAgent starts at the sign-in. After a restart, also one for an update, nobody gets through until then, and with FileVault on macOS cannot sign anybody in by itself. What of that can be read without rights is said. A LaunchDaemon would start before the sign-in, and needs root.
- **With the Mac its relay is gone too.** With a server another computer could still be reached.
- **The port in the router stays open** behind `uninstall --here` until somebody closes it there. It says so.
- **An older monad in the same place does not know the job,** and the relay then fails again every ten seconds: take it away first.

### Considered

- **To have monad open the port itself,** by what macOS has for it (NAT-PMP, PCP or UPnP): a step of its own, because it changes something outside of this computer.
- **A LaunchDaemon with a user of its own:** better behind a restart, and it needs root for the install and for each renewal. The sandbox takes away more than a user of its own would.
- **The relay inside monadd:** one program less. But then the one that everybody in the internet can talk to would be the one that has the sessions.
- **The same profile for a relay by hand:** who runs `monad relay --allow` knows where he runs it, and on Linux it has systemd for that.
- **To ask somebody outside whether the port is open:** there is nobody to ask who would not learn the address of the home with it.

### Tests

- `apps/cli/test/relay-here.test.ts` and `relay-mac.test.ts`, on a Mac: a compiled monad, Apple's sandbox, a made-up launchctl, a made-up router, and relays on 127.0.0.1 and ::1 alone. The first has what the person reads and answers: the whole way to a phone that comes through; each kind of address; that no phone is told before the person says that the port is open; what goes on after Ctrl-C; an install that breaks off; a monad that was renewed or moved; another port, and the relay at the old one until then; a new address; what a phone has shown of the port, and for how long that holds; another computer. The second has the job: what a program in the profile can do; no sandbox; the log; a port that somebody has; each step that fails; a launchd that lets nothing go; two commands at once; the end without monadd; and, as a program in a home of its own, beside monadd's own job, with Ctrl-C and with a window that is closed.
- `apps/cli/test/relay-here-moves.test.ts`, on the same Mac: from a server to this Mac and back with a real monadd, one that does not work, and the fourth choice of `monad relay install`.
- `apps/cli/test/relay-here-servers.test.ts` and `relay-here-beside.test.ts`, with a Mac that is made up and a real relay in the test itself: a name that is led from the home to a server and back, at the same port and at another one, by ssh and by an order, and where the router says nothing; a name that is still to be led to the home, and that stays until it is; who ends the command while it waits for the line; this Mac beside two servers, as the present one, the old one and one that is called no more; each server at its port, in whatever order they came; files that somebody else can have written; what a word to delete a server leaves open; for which of two a phone counts; and a monadd that can call one relay only.
- `apps/cli/test/router.test.ts`: what `dns-sd` prints, in the format that its program has, and how it is ended. `relay-job.test.ts`: the log and its limit.
- `packages/engine/test/relay-here.test.ts`, `apps/daemon/test/relay-line.test.ts` and `app-relay-moves.test.ts`: who is called first, an address that goes from this Mac to a server and back, another address of this Mac, a silent server at the same port, one of two at one address that is away for a moment, and a file that is refused.
- `apps/cli/test/relay-here-on-runner.ts` does it with the real launchd on GitHub's Mac: the start, a crash, a log that is too large, a renewed monad, the start from the file alone, and that nothing stays. It refuses to run anywhere else.
- Not tried: a router, `dns-sd -X` itself, a real restart, a question of macOS's firewall, and a phone over mobile data.
