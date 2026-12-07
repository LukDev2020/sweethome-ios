import SwiftUI
import UIKit

enum FontScaleLevel: String, CaseIterable {
    case standard = "standard"
    case large = "large"
    case extraLarge = "extraLarge"
    case huge = "huge"

    var scale: CGFloat {
        switch self {
        case .standard:  return 1.0
        case .large:     return 1.25
        case .extraLarge: return 1.5
        case .huge:      return 1.75
        }
    }

    var label: String {
        LanguageManager.shared.localized("fontScale.\(rawValue)")
    }

    var icon: String {
        switch self {
        case .standard:  return "textformat.size.smaller"
        case .large:     return "textformat.size"
        case .extraLarge: return "textformat.size.larger"
        case .huge:      return "textformat.size.larger"
        }
    }
}

/// The app's text size. Until the person picks one in the app ("Text size"), it
/// follows iOS Settings → Display → Text Size: older people often set large text
/// there, and the app's own fonts (`Font.scaled`) ignored it.
final class FontScaleManager: ObservableObject {
    static let shared = FontScaleManager()
    static let storageKey = "fontScaleLevel"

    @Published var level: FontScaleLevel {
        didSet {
            guard !followingSystem else { return }
            isChosenInApp = true
            defaults.set(level.rawValue, forKey: Self.storageKey)
        }
    }

    /// A size was picked in the app; iOS's text size no longer applies
    private(set) var isChosenInApp: Bool

    var scale: CGFloat { level.scale }

    private let defaults: UserDefaults
    private let systemCategory: () -> UIContentSizeCategory
    private var followingSystem = false
    private var observer: NSObjectProtocol?
    private let notificationCenter: NotificationCenter

    init(defaults: UserDefaults = .standard,
         systemCategory: @escaping () -> UIContentSizeCategory = FontScaleManager.currentSystemCategory,
         notificationCenter: NotificationCenter = .default) {
        self.defaults = defaults
        self.systemCategory = systemCategory
        self.notificationCenter = notificationCenter
        if let saved = defaults.string(forKey: Self.storageKey).flatMap(FontScaleLevel.init(rawValue:)) {
            level = saved
            isChosenInApp = true
        } else {
            level = Self.level(for: systemCategory())
            isChosenInApp = false
        }
        observer = notificationCenter.addObserver(forName: UIContentSizeCategory.didChangeNotification,
                                                  object: nil, queue: .main) { [weak self] _ in
            self?.systemTextSizeChanged()
        }
    }

    deinit {
        if let observer { notificationCenter.removeObserver(observer) }
    }

    /// iOS's text size changed while the app runs: follow it unless a size was picked here
    func systemTextSizeChanged() {
        guard !isChosenInApp else { return }
        let next = Self.level(for: systemCategory())
        guard next != level else { return }
        followingSystem = true
        level = next
        followingSystem = false
    }

    /// iOS text size → the app's four steps (the app's steps are bigger: body text
    /// is 17 pt at Large, 21 at XXL, 23 at XXXL, 28+ at the accessibility sizes)
    static func level(for category: UIContentSizeCategory) -> FontScaleLevel {
        switch category {
        case .extraExtraLarge:
            return .large
        case .extraExtraExtraLarge, .accessibilityMedium:
            return .extraLarge
        case .accessibilityLarge, .accessibilityExtraLarge, .accessibilityExtraExtraLarge,
             .accessibilityExtraExtraExtraLarge:
            return .huge
        default:   // extraSmall … extraLarge, unspecified
            return .standard
        }
    }

    static func currentSystemCategory() -> UIContentSizeCategory {
        Thread.isMainThread ? UIApplication.shared.preferredContentSizeCategory : .unspecified
    }
}

// MARK: - Scaled Font

extension Font {
    /// Drop-in replacement for `.system(size:weight:design:)` that applies the user's font scale.
    /// Body text (<=24pt) gets full scaling; larger sizes get dampened scaling to avoid blowup.
    static func scaled(size: CGFloat, weight: Font.Weight = .regular, design: Font.Design = .default) -> Font {
        let factor = FontScaleManager.shared.scale
        let scaledSize: CGFloat
        if size <= 24 {
            scaledSize = size * factor
        } else {
            // Dampen scaling for large sizes: half the extra scale
            scaledSize = size * (1 + (factor - 1) * 0.5)
        }
        return .system(size: scaledSize, weight: weight, design: design)
    }
}
