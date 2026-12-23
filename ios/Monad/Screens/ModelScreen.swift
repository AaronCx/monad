import MonadModels
import SwiftUI

/// Where the model and the effort of a conversation are chosen, from the next message on.
struct ModelScreen: View {
    var talk: ConversationModel

    var body: some View {
        ScrollView {}
            .background { Look.page.ignoresSafeArea() }
            .navigationTitle(ModelWords.model).navigationBarTitleDisplayMode(.inline).closeButton()
    }
}
