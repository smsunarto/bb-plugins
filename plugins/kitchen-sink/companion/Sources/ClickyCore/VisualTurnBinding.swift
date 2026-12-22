import Foundation

/// Correlates the companion's request marker with BB's authoritative input acceptance.
/// Turn starts and model output cannot select the visual's owning turn.
public struct VisualTurnBinding: Codable, Equatable, Sendable {
    public let nonce: String
    public let afterSequence: Int
    public private(set) var clientRequestID: String?
    public private(set) var turnID: String?

    public init(nonce: String, afterSequence: Int) {
        self.nonce = nonce
        self.afterSequence = afterSequence
    }

    public mutating func observe(_ event: BBEvent) {
        guard event.seq > afterSequence, turnID == nil else { return }
        switch event.kind {
        case let .userMessage(text):
            guard clientRequestID == nil, let requestID = event.clientRequestID, !requestID.isEmpty else { return }
            let marker = "Clicky request: \(nonce)"
            // Swift treats CRLF as one Character. Match complete lines only.
            let lines = text.split(whereSeparator: { $0 == "\n" || $0 == "\r\n" })
            if lines.contains(where: { $0 == marker }) { clientRequestID = requestID }
        case let .turnInputAccepted(requestID):
            guard let boundRequestID = clientRequestID, requestID == boundRequestID,
                  let acceptedTurnID = event.turnID, !acceptedTurnID.isEmpty else { return }
            turnID = acceptedTurnID
        default:
            break
        }
    }

    public func matches(_ event: BBEvent) -> Bool {
        guard event.seq > afterSequence, let turnID, let eventTurnID = event.turnID else { return false }
        return turnID == eventTurnID
    }
}
