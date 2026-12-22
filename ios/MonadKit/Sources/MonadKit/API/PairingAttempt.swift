import Foundation

/// The phone's side of a pairing: it takes the code, shows six digits, and collects its token once a person has typed
/// them on the computer.
public actor PairingAttempt {
    /// What the person types on the computer. Computed here, so that nobody between can change it.
    public nonisolated let digits: String
    public nonisolated let link: PairingLink

    /// What the computer will call this phone. Without what nobody can see, so it can differ from the one that was given.
    public nonisolated let name: String

    private let key: any DeviceKey
    private let transport: any Transport
    private let now: @Sendable () -> ContinuousClock.Instant
    private var number: (nonce: String, at: ContinuousClock.Instant)?
    /// monadd takes a number for a minute. The person may take a part of it to confirm.
    private static let fresh: Duration = .seconds(30)

    public init(
        _ link: PairingLink, name: String, key: any DeviceKey, transport: any Transport,
        now: @escaping @Sendable () -> ContinuousClock.Instant = { .now }
    ) {
        self.link = link
        self.now = now
        self.name = DeviceName.clean(name)
        self.key = key
        self.transport = transport
        digits = link.digits(for: key.publicKey)
    }

    /// Tells the machine who wants in. `refused` with "pairing_used" means that someone else was first with this code.
    public func ask() async throws(MachineFailure) {
        struct Request: Encodable { var pairingId, secret, name, publicKey, keyKind: String }
        struct Reply: Decodable { var nonce: String }
        let request = Request(
            pairingId: link.pairingId, secret: Base64URL.encode(link.secret), name: name, publicKey: Base64URL.encode(key.publicKey), keyKind: key.kind)
        let reply: Reply = try await post("/app/v1/pair", encode(request))
        number = (reply.nonce, now())
    }

    /// Nil as long as the digits are not typed. Every call asks for a signature. What fails without being final can be
    /// tried again for as long as the code is good.
    public func collect() async throws(MachineFailure) -> Credentials? {
        struct Request: Encodable { var pairingId: String }
        struct Reply: Decodable { var status: String; var nonce, deviceId, token: String? }
        // The machine gives the same key another number, after an answer that was lost and when the last one is old: typing
        // the digits takes its time.
        if number.map({ $0.at.duration(to: now()) > Self.fresh }) ?? true { try await ask() }
        guard let nonce = number?.nonce else { throw .unreadable("no number to sign") }
        number = nil
        let path = "/app/v1/pair/token"
        let body = try encode(Request(pairingId: link.pairingId))
        let fields = SignedRequestFields(method: "POST", target: path, machineId: link.machineId, subjectId: link.pairingId, nonce: nonce, body: body)
        let signature: String
        do {
            signature = try await key.sign(fields, reason: "Pair with this computer")
        } catch {
            throw .notConfirmed(error.localizedDescription)
        }
        let reply: Reply = try await post(path, body, ["Monad-Nonce": nonce, "Monad-Signature": signature])
        if reply.status == "waiting" {
            number = reply.nonce.map { ($0, now()) }
            return nil
        }
        guard reply.status == "paired", let device = reply.deviceId, let token = reply.token, device.utf8.count == 36,
            token.hasPrefix("mnd_\(device)_"), Base64URL.decode(String(token.dropFirst("mnd_\(device)_".count)))?.count == 32
        else {
            throw .unreadable("not a token")
        }
        return Credentials(machineId: link.machineId, address: link.address.absoluteString, deviceId: device, token: token)
    }

    private func post<T: Decodable>(_ path: String, _ body: Data, _ headers: [String: String] = [:]) async throws(MachineFailure) -> T {
        var request = URLRequest(url: link.address.appending(path: path), timeoutInterval: 20)
        request.httpMethod = "POST"
        request.httpBody = body
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        let data: Data
        let head: HTTPURLResponse
        do {
            (data, head) = try await transport.send(request)
        } catch {
            throw .unreachable(error.localizedDescription)
        }
        guard (200..<300).contains(head.statusCode) else { throw .refusal(head.statusCode, data) }
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw .unreadable(String(describing: error))
        }
    }

    private func encode(_ value: some Encodable) throws(MachineFailure) -> Data {
        do {
            return try JSONEncoder().encode(value)
        } catch {
            throw .unreadable(String(describing: error))
        }
    }
}
