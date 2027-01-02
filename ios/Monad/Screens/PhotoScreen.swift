import MonadKit
import MonadModels
import SwiftUI
import UIKit

/// One photo, as large as the screen, and larger with two fingers: what somebody photographs for an agent is mostly text.
struct PhotoScreen: View {
    var photos: any TakesPhotos
    var shown: ShownPhoto

    private var now: OnScreen? {
        switch shown {
        case .sent(let photo, let number, let count): return OnScreen(sha256: photo.sha256, title: PhotoWords.title(number, of: count))
        case .chosen(let id):
            let items = photos.tray.items.filter { $0.file == nil }
            return items.firstIndex { $0.id == id }.map { OnScreen(sha256: items[$0].sha256, title: PhotoWords.title($0 + 1, of: items.count)) }
        case .file, .words: return nil
        }
    }

    var body: some View {
        WholeScreen(
            photos: photos, shown: shown, what: 1, now: now,
            ask: { sha256 async throws(PhotoMiss) in try await photos.photo(sha256, longest: PhotoShelf.whole, isFirst: true) }
        ) { image, now in
            ZoomedPhoto(image: image).accessibilityElement().accessibilityLabel(Text(verbatim: now.title)).accessibilityAddTraits(.isImage)
        } beside: { _, _ in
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
