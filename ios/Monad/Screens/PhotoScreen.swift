import MonadKit
import MonadModels
import SwiftUI
import UIKit

/// One photo, as large as the screen, and larger with two fingers: what somebody photographs for an agent is mostly text. Where there is none, it says why.
struct PhotoScreen: View {
    var photos: any TakesPhotos
    var shown: ShownPhoto
    @State private var image: CGImage?
    @State private var miss: PhotoMiss?
    @State private var tries = 0
    /// It stays while this goes away, when a chosen one has no place any more.
    @State private var title = ""
    @Environment(\.dismiss) private var dismiss

    private struct Ask: Equatable {
        var sha256: String?
        var isAway: Bool
        var tries: Int
    }

    /// Nil once it was taken out, or could not be loaded.
    private var place: (sha256: String?, title: String)? {
        switch shown {
        case .sent(let sha256, let number, let count): return (sha256, PhotoWords.title(number, of: count))
        case .chosen(let id):
            let items = photos.tray.items
            return items.firstIndex { $0.id == id }.map { (items[$0].sha256, PhotoWords.title($0 + 1, of: items.count)) }
        }
    }
    private var chosen: UUID? { if case .chosen(let id) = shown { id } else { nil } }

    var body: some View {
        ZStack {
            if let image {
                ZoomedPhoto(image: image).accessibilityElement().accessibilityLabel(Text(verbatim: title)).accessibilityAddTraits(.isImage)
            } else if let miss {
                none(miss)
            } else {
                VStack(spacing: Look.Gap.medium) {
                    ProgressView()
                    Text("Loading").font(.subheadline).foregroundStyle(Look.quiet)
                }
                .accessibilityElement(children: .combine)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background { Look.page.ignoresSafeArea() }
        .bottomBar(isShown: chosen != nil) {
            // It closes this too, as everything does that takes the photo out.
            Button("Remove") { if let chosen { photos.takeOut(chosen) } }.buttonStyle(QuietButton())
        }
        .navigationTitle(Text(verbatim: title)).navigationBarTitleDisplayMode(.inline).closeButton()
        .onChange(of: place?.title, initial: true) { if let place { title = place.title } else { dismiss() } }
        .task(id: Ask(sha256: place?.sha256, isAway: photos.isAway, tries: tries)) {
            guard let sha256 = place?.sha256, image == nil else { return }
            miss = nil
            do throws(PhotoMiss) {
                image = try await photos.photo(sha256, longest: PhotoShelf.whole, isFirst: true)
            } catch { if !Task.isCancelled { miss = error } }
        }
    }

    /// With the largest letters it scrolls.
    private func none(_ miss: PhotoMiss) -> some View {
        GeometryReader { space in
            ScrollView {
                VStack(spacing: Look.Gap.large) {
                    Image(systemName: photos.sign(for: miss)).font(.system(size: 40)).foregroundStyle(Look.quiet).accessibilityHidden(true)
                    Text(verbatim: photos.words(for: miss)).font(.subheadline).foregroundStyle(Look.ink).multilineTextAlignment(.center)
                    if miss == .missed, !photos.isAway { Button("Try again") { tries += 1 }.buttonStyle(QuietButton()).frame(maxWidth: 220) }
                }
                .padding(Look.Gap.wide).frame(maxWidth: .infinity, minHeight: space.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
    }
}

/// SwiftUI has nothing that is made larger around the place of the fingers.
private struct ZoomedPhoto: UIViewRepresentable {
    var image: CGImage

    func makeUIView(context _: Context) -> PhotoBox { PhotoBox(UIImage(cgImage: image)) }
    func updateUIView(_: PhotoBox, context _: Context) {}

    final class PhotoBox: UIScrollView, UIScrollViewDelegate {
        private let photo: UIImageView
        private var room = CGSize.zero

        init(_ image: UIImage) {
            photo = UIImageView(image: image)
            super.init(frame: .zero)
            delegate = self
            contentInsetAdjustmentBehavior = .never
            (showsVerticalScrollIndicator, showsHorizontalScrollIndicator) = (false, false)
            photo.accessibilityIgnoresInvertColors = true
            addSubview(photo)
            let twice = UITapGestureRecognizer(target: self, action: #selector(tappedTwice))
            twice.numberOfTapsRequired = 2
            addGestureRecognizer(twice)
        }

        @available(*, unavailable) required init?(coder _: NSCoder) { fatalError("made in code only") }

        override func layoutSubviews() {
            super.layoutSubviews()
            guard room != bounds.size, bounds.width > 0, bounds.height > 0, let size = photo.image?.size else { return }
            // As when the phone is folded: all of it is to be seen again.
            room = bounds.size
            zoomScale = 1
            let fit = min(room.width / size.width, room.height / size.height)
            photo.frame = CGRect(origin: .zero, size: CGSize(width: size.width * fit, height: size.height * fit))
            contentSize = photo.frame.size
            // Until each of its points is as large as four of the screen, and a small one a little too.
            maximumZoomScale = max(3, 4 / (fit * traitCollection.displayScale))
            keepInTheMiddle()
            contentOffset = CGPoint(x: -contentInset.left, y: -contentInset.top)
        }

        private func keepInTheMiddle() {
            let (side, above) = (max(0, (bounds.width - contentSize.width) / 2), max(0, (bounds.height - contentSize.height) / 2))
            contentInset = UIEdgeInsets(top: above, left: side, bottom: above, right: side)
        }

        func viewForZooming(in _: UIScrollView) -> UIView? { photo }
        func scrollViewDidZoom(_: UIScrollView) { keepInTheMiddle() }

        /// Larger around that place, and back.
        @objc private func tappedTwice(_ tap: UITapGestureRecognizer) {
            if zoomScale > 1 { return setZoomScale(1, animated: true) }
            let (place, scale) = (tap.location(in: photo), min(3, maximumZoomScale))
            let size = CGSize(width: bounds.width / scale, height: bounds.height / scale)
            zoom(to: CGRect(x: place.x - size.width / 2, y: place.y - size.height / 2, width: size.width, height: size.height), animated: true)
        }
    }
}
