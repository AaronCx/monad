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

**A paired phone needs no new pairing**, and what it signs is the same on every way: the address of `app.json`, which is Tailscale's, stands in it as
before, wherever the phone connects to.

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
  when it comes over Tailscale later. One that paired over Tailscale is refused there with another login, as before. So a phone that lost the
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

`"home": true` in `app.json` switches it on. It is open only while the app listener is (a phone is paired, or pairs), and shut with it. Switching it off cuts what came through it at once,
and leaves the connections over Tailscale alone. A port that is taken is logged once and tried again every 30 seconds, and the rest goes on.
An `app.json` that cannot be read now changes nothing here and is read again as often: without the address in it nobody gets in anyway.

An older monadd does not know `home` and refuses the whole file, so that phones reach nothing. Switch it off before you go back to one.

### What the phone and the computer hear of it

`GET /app/v1/machine` tells a paired phone, on every way, which ways are open now (capability `ways-v1`):
`"ways":[{"kind":"home","hosts":["192.168.50.20","studio.local"],"port":7333}]`. `hosts` are the computer's addresses in private networks and, as the last, its name in `.local`: a phone that asks
for that name asks everybody around it, so it takes the addresses first. The list is whole, and empty where the door is shut or the computer has no such address, so a phone forgets what is no longer in it. A phone leaves out a `kind` that it does not know.
The answer is signed, so nobody else can send a phone elsewhere. `packages/protocol/src/ways-examples.json` has examples for the app's tests, with a certificate.

At the computer `PUT /v1/app/ways` on the master listener takes `{"home":true}` or `{"home":false}`. monadd writes `app.json` and opens or closes at once, and its answer says how it stands: `ways` as
above, or in `closed` why the door is not open: `nobody_paired`, or `cannot_open` with the reason. A computer without an address for phones is refused (`no_address`): a request that names none cannot be checked.
No phone can switch this. A program of the person's can, because it can read the daemon token: that opens a port, and lets nobody in.

### The command

`monad device expose --home` says what opens and where, that others can see it, and what it means for a lost phone, and asks. Without a terminal it needs `--yes`. `monad device unexpose --home` closes it.
`monad device list` says how it stands. `monad device unexpose` ends Tailscale's way and keeps the address in `app.json` while this door may be open, because the phones go on signing it. It writes `"withdrawn": true`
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
  listens; what a phone is told when the network changes; what a port that is taken leaves behind; and what a revocation and switching off cut.
- `apps/daemon/test/app-door.test.ts` switches it at a real monadd, and `apps/cli/test/device-home.test.ts` runs the commands against one.
- **On Windows an agent kept the port.** Bun marks a listener there as something that programs inherit (1.3.14, measured on 2026-12-30 for `node:net`, `node:tls`, `node:http` and `Bun.serve`). An agent
  that had started while the door was open held port 7333 when it was switched off: who connected then heard nothing, and to open it again failed with a port in use, until that agent ended.
  `packages/engine/src/own-ports.ts` takes the mark away as each of monadd's three ports opens, but not on Windows for ARM, where Bun cannot ask for it. The test in `app-home.test.ts` that starts a
  program while the door is open, and `own-ports.test.ts` for the master listener, are red on Windows without it.
- No test listens on port 7333 or on an address of a network. No iPhone has used the door, and whether a firewall lets a monadd that starts by itself listen was not tried, on no system.

## The relay

Date: 2026-12-30
Status: accepted. The computer's side is built. The app does not use it yet.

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
  each relay would have to know it. Who carries the words of a computer to another relay gets no more than what a relay has.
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
- It calls nobody, writes nothing to a disk, and says when a computer comes and goes, and never an address.

#### monadd's side

monadd keeps one line to the relay (`apps/daemon/src/app/relay-line.ts`) while the person named one and a phone is paired, and opens one more connection for each that a phone asks for. It leads that to a door of its own.

- **A door of the relay's own:** the same TLS listener and app server as for the home network, once more, on a free port of 127.0.0.1. All that comes through the relay has one address there, so with one door for
  both the places of those that wait would be shared, and a flood on one side would take them from the other. While only the relay is on, nothing listens in the home network. What the app servers
  remember is one: a request that ran on any way runs on none again.
- It knows devices and no pairings. Nobody pairs through a relay: a pairing's id gets the bare 401 of every stranger there.
- **It comes back by itself:** after 1 second, then 2, 4 and up to 60. The wait begins anew behind a line that stood for a minute. Whoever switches it on again, or asks for the same relay once more, has it try at once.
- **After each failed try it looks on 127.0.0.1 at the same port.** Many routers do not take a connection back in that came from inside to their own outer address, and then a relay on the same computer is found all the same.
  A relay on another machine at home needs a router that does that.
- It signs what looks like a relay's number and nothing else. What does not talk like a relay is none, and the reason is said: no connection, no answer within ten seconds, no relay, a relay without this computer's name.
- **Whatever is said on the line, monadd goes on for everybody else.** The line is plain, so that can be anybody on the way to the relay, not only its operator. monadd has 64 places for phones' connections there, twice what a relay
  has. Above that it opens none and ends none, because an end takes its time and numbers can come faster. A place is free again a second after its connection ended, so there are no more than 64 in a second, however fast they are
  cut: the system has only so many ports, and keeps each for a while. A line that says more than 1 MiB within 30 seconds is no relay's, and is cut. Measured on Linux without these three: behind 40,000 numbers in one piece a
  request to the same process waited for 13 seconds, a relay that cut each connection took every port that the system had for that, and one that sent empty lines without end stopped the process for as long as it went on.
- **One that left while something still waited for it is cut here at once.** Bun 1.3.14 says that it ended and sends no more to it, but it never says that the connection is over, and its time limit does not come any more
  (measured on macOS and Linux). Without the cut each large answer that a phone broke off took one of the 64 places until monadd started again, more than 50 of 70 on each of the two. The relay joins its connections in the same way.
- An `app.json` that cannot be read leaves the line as it is. When the last phone goes, it ends behind that phone's last answer.

**Switching it on.** `"relay": "<host>:<port>"` in `app.json`, absent by default. The host is a name, an IPv4 address or an IPv6 address in brackets, and the port has to be named. `PUT /v1/app/ways` on the master listener takes
`{"relay":"relay.example.net:7334"}` or `{"relay":null}`, one way at a time, and waits up to five seconds for the first try, so that its answer can say how it went. `relay` in the answer has the address, the computer's
name there, and `state`: `nobody_paired`, `trying`, `connected`, `here` (found on this computer and not at the address), `refused` (it does not have this name), or `unreachable` with the reason in `error`. As with the
other door, a computer without an address for phones is refused, that address stays in `app.json` for as long as one of the ways is on, and an older monadd refuses a file with this field: switch it off before you go back to one.

**What a phone hears:** one more entry in `ways`, with everything that it needs: `{"kind":"relay","host":"relay.example.net","port":7334,"name":"m-53b713696e6d8b0db77292f50a8a90e4"}`. It asks there with CONNECT for the name, and speaks TLS
with the computer behind the 200, with the same check of the key. The relay stands in the list also while the line to it is down: a phone that is away hears nothing new, and needs it for later. **An app that does not know this
kind leaves it out** and keeps the others, so nothing is asked of it. A list that it drops whole for one unknown entry would be the app's fault, and `ways-examples.json` has an answer to try that with.

**The command.** `monad device expose --relay <host:port>` says who can see what and what it means for a lost phone, asks, and prints the line to run on the relay's machine, with this computer's name in it. `monad device unexpose --relay`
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
- Every test listens on loopback, on a port that the system gives, and calls nobody else. None on 7334.
- Tried by hand: the compiled program in a Linux container, with no network but loopback, no rights, no environment and nothing that it could write to. Not tried: a server in the internet, a router, a phone on mobile data, and
  the app.
