import Foundation
import SQLite3

/// As much of SQLite as the store needs. Not for two threads at once: an actor owns it.
final class SQLite {
    struct Failure: Error, Equatable {
        var code: Int32
        var message: String
    }

    enum Value {
        case integer(Int64)
        case real(Double)
        case text(String)
        case blob(Data)
        case null
    }

    struct Row {
        fileprivate let statement: OpaquePointer

        func integer(_ column: Int32) -> Int64 { sqlite3_column_int64(statement, column) }
        func isNull(_ column: Int32) -> Bool { sqlite3_column_type(statement, column) == SQLITE_NULL }
        func text(_ column: Int32) -> String { sqlite3_column_text(statement, column).map { String(cString: $0) } ?? "" }
        func blob(_ column: Int32) -> Data {
            guard let bytes = sqlite3_column_blob(statement, column) else { return Data() }
            return Data(bytes: bytes, count: Int(sqlite3_column_bytes(statement, column)))
        }
    }

    private var handle: OpaquePointer?
    private var statements: [String: OpaquePointer] = [:]

    init(path: String) throws {
        var opened: OpaquePointer?
        let code = sqlite3_open_v2(path, &opened, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOMUTEX, nil)
        guard code == SQLITE_OK, let opened else {
            defer { sqlite3_close_v2(opened) }
            throw Failure(code: code, message: opened.map { String(cString: sqlite3_errmsg($0)) } ?? "cannot open")
        }
        handle = opened
        sqlite3_busy_timeout(handle, 2000)
    }

    deinit { close() }

    /// Nothing works after this, and the file can be deleted: SQLite deletes what it keeps beside it by name, also when there
    /// is another database of that name by then.
    func close() {
        statements.values.forEach { sqlite3_finalize($0) }
        statements = [:]
        sqlite3_close_v2(handle)
        handle = nil
    }

    func script(_ sql: String) throws {
        guard handle != nil else { throw Failure(code: SQLITE_MISUSE, message: "closed") }
        guard sqlite3_exec(handle, sql, nil, nil, nil) == SQLITE_OK else { throw failure() }
    }

    func run(_ sql: String, _ values: Value...) throws {
        try step(sql, values) { _ in }
    }

    func query<T>(_ sql: String, _ values: Value..., read: (Row) throws -> T) throws -> [T] {
        try query(sql, values: values, read: read)
    }

    func query<T>(_ sql: String, values: [Value], read: (Row) throws -> T) throws -> [T] {
        var found: [T] = []
        try step(sql, values) { found.append(try read($0)) }
        return found
    }

    /// All of it or nothing.
    func transaction<T>(_ body: () throws -> T) throws -> T {
        try script("BEGIN IMMEDIATE")
        do {
            let result = try body()
            try script("COMMIT")
            return result
        } catch {
            try? script("ROLLBACK")
            throw error
        }
    }

    private func step(_ sql: String, _ values: [Value], each: (Row) throws -> Void) throws {
        let statement = try prepared(sql)
        defer {
            sqlite3_reset(statement)
            sqlite3_clear_bindings(statement)
        }
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        for (index, value) in values.enumerated() {
            let at = Int32(index + 1)
            let code =
                switch value {
                case .integer(let number): sqlite3_bind_int64(statement, at, number)
                case .real(let number): sqlite3_bind_double(statement, at, number)
                case .text(let text): sqlite3_bind_text(statement, at, text, -1, transient)
                case .blob(let data): data.withUnsafeBytes { sqlite3_bind_blob64(statement, at, $0.baseAddress, UInt64($0.count), transient) }
                case .null: sqlite3_bind_null(statement, at)
                }
            guard code == SQLITE_OK else { throw failure() }
        }
        while true {
            switch sqlite3_step(statement) {
            case SQLITE_ROW: try each(Row(statement: statement))
            case SQLITE_DONE: return
            default: throw failure()
            }
        }
    }

    private func prepared(_ sql: String) throws -> OpaquePointer {
        guard handle != nil else { throw Failure(code: SQLITE_MISUSE, message: "closed") }
        if let known = statements[sql] { return known }
        var made: OpaquePointer?
        guard sqlite3_prepare_v3(handle, sql, -1, UInt32(SQLITE_PREPARE_PERSISTENT), &made, nil) == SQLITE_OK, let made else { throw failure() }
        statements[sql] = made
        return made
    }

    private func failure() -> Failure {
        Failure(code: sqlite3_extended_errcode(handle), message: String(cString: sqlite3_errmsg(handle)))
    }
}
