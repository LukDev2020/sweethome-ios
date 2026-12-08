import SwiftUI

// MARK: - Feature Disclosure Sheet
//
// Shown once per feature on first use. Tracked by AppStorage
// with versioned key — if legal updates the copy, it re-shows.
//
// From PDF section 3:
//   "其余告知不进入引导流程，在各功能首次使用时就地弹出。
//    此种做法可证明用户在具体那一刻被具体告知，
//    举证效力远强于注册时的一次性打包同意。"
//
//   Features with requiresOptIn show "开启 | 暂不开启" buttons.
//   Others show a single acknowledge button.

struct FeatureDisclosureView: View {
    let feature: DisclaimerCopy.FeatureDisclosure
    var emergencyNumber: String = "112"
    var abroadHint: String = ""
    let onAcknowledge: (Bool) -> Void  // true = granted, false = denied

    // Design system
    private let ink = Color.appInk
    private let inkDeep = Color(red: 8/255, green: 15/255, blue: 27/255)
    private let lamp = Color(red: 232/255, green: 163/255, blue: 61/255)

    var body: some View {
        VStack(spacing: 0) {
            // Drag indicator
            RoundedRectangle(cornerRadius: 2.5)
                .fill(Color(.systemGray4))
                .frame(width: 36, height: 5)
                .padding(.top, 10)
                .padding(.bottom, 20)

            // Icon
            Image(systemName: feature.icon)
                .font(.scaled(size: 36, weight: .light))
                .foregroundStyle(lamp)
                .padding(.bottom, 20)

            // Title
            Text(feature.title)
                .font(.scaled(size: 20, weight: .bold, design: .serif))
                .foregroundStyle(ink)
                .padding(.bottom, 14)

            // Body
            Text(feature.body(emergencyNumber: emergencyNumber, abroadHint: abroadHint))
                .font(.scaled(size: 14))
                .foregroundStyle(ink.opacity(0.72))
                .lineSpacing(6)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 4)

            Spacer().frame(height: 32)

            if feature.requiresOptIn {
                // Two buttons: 开启 | 暂不开启
                HStack(spacing: 12) {
                    Button {
                        ConsentLogger.shared.logFeatureDisclosure(feature, granted: false)
                        onAcknowledge(false)
                    } label: {
                        Text(LanguageManager.shared.localized("disclosure.button.notNow"))
                            .font(.scaled(size: 15, weight: .medium))
                            .foregroundStyle(ink.opacity(0.6))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 14)
                            .background(Color(.systemGray6))
                            .clipShape(RoundedRectangle(cornerRadius: 13))
                    }

                    Button {
                        ConsentLogger.shared.logFeatureDisclosure(feature, granted: true)
                        onAcknowledge(true)
                    } label: {
                        Text(LanguageManager.shared.localized("disclosure.button.enable"))
                            .font(.scaled(size: 15, weight: .medium))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 14)
                            .background(Color.inkSolid)
                            .clipShape(RoundedRectangle(cornerRadius: 13))
                    }
                }
            } else {
                // Single button
                // The SOS notice appears when the SOS button is first pressed; this only closes
                // it ("send SOS" here read as if it sent one). Sending still needs the full hold.
                let buttonText = LanguageManager.shared.localized("disclosure.button.understood")
                Button {
                    ConsentLogger.shared.logFeatureDisclosure(feature, granted: true)
                    onAcknowledge(true)
                } label: {
                    Text(buttonText)
                        .font(.scaled(size: 15, weight: .medium))
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 14)
                        .background(Color.inkSolid)
                        .clipShape(RoundedRectangle(cornerRadius: 13))
                }
            }

            Spacer().frame(height: 16)
        }
        .padding(.horizontal, 24)
        .presentationDetents([.medium])
        .presentationDragIndicator(.hidden)
        .interactiveDismissDisabled()
    }
}

// MARK: - View Modifier for Feature Disclosure

struct FeatureDisclosureModifier: ViewModifier {
    let feature: DisclaimerCopy.FeatureDisclosure
    let trigger: Binding<Bool>

    @AppStorage private var acknowledged: Bool
    @State private var showSheet = false
    let emergencyNumber: String
    let abroadHint: String

    init(feature: DisclaimerCopy.FeatureDisclosure, trigger: Binding<Bool>, emergencyNumber: String, abroadHint: String = "") {
        self.feature = feature
        self.trigger = trigger
        self.emergencyNumber = emergencyNumber
        self.abroadHint = abroadHint
        self._acknowledged = AppStorage(wrappedValue: false, feature.storageKey)
    }

    func body(content: Content) -> some View {
        content
            .onChange(of: trigger.wrappedValue) { _, newValue in
                if newValue && !acknowledged {
                    showSheet = true
                }
            }
            .sheet(isPresented: $showSheet) {
                FeatureDisclosureView(feature: feature, emergencyNumber: emergencyNumber, abroadHint: abroadHint) { granted in
                    acknowledged = true
                    showSheet = false
                    if !granted {
                        trigger.wrappedValue = false
                    }
                }
            }
    }
}

extension View {
    /// Attach a feature disclosure sheet that shows on first trigger.
    func featureDisclosure(
        _ feature: DisclaimerCopy.FeatureDisclosure,
        trigger: Binding<Bool>,
        emergencyNumber: String = "112",
        abroadHint: String = ""
    ) -> some View {
        modifier(FeatureDisclosureModifier(feature: feature, trigger: trigger, emergencyNumber: emergencyNumber, abroadHint: abroadHint))
    }
}
