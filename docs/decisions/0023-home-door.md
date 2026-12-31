# 0023: A door for the home network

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
