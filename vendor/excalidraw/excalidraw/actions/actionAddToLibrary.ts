import { LIBRARY_DISABLED_TYPES, randomId } from "@excalidraw/common";
import { deepCopyElement } from "@excalidraw/element";

import { CaptureUpdateAction } from "@excalidraw/history";

import { LibraryIcon } from "../components/icons";
import { t } from "../i18n";

import { mergeLibraryItems } from "../data/library";

import { register } from "./register";

export const actionAddToLibrary = register({
  name: "addToLibrary",
  icon: LibraryIcon,
  trackEvent: { category: "element" },
  perform: (elements, appState, _, app) => {
    const selectedElements = app.scene.getSelectedElements({
      selectedElementIds: appState.selectedElementIds,
      includeBoundTextElement: true,
      includeElementsInFrames: true,
    });

    for (const type of LIBRARY_DISABLED_TYPES) {
      if (selectedElements.some((element) => element.type === type)) {
        return {
          captureUpdate: CaptureUpdateAction.EVENTUALLY,
          appState: {
            ...appState,
            errorMessage: t(`errors.libraryElementTypeError.${type}`),
          },
        };
      }
    }

    return app.library
      .getLatestLibrary()
      .then((items) => {
        // The fork's dedupe (the owner: "you cannot save the same element
        // a million times into your library"): the add goes through the
        // SAME unique-merge third-party installs use — an item whose
        // elements are already in the library (same ids, versions and
        // order, the exact bytes a re-saved selection produces) is
        // dropped, not prepended again. A genuinely new item still leads.
        const newItem = {
          id: randomId(),
          status: "unpublished" as const,
          elements: selectedElements.map(deepCopyElement),
          created: Date.now(),
        };
        const merged = mergeLibraryItems(items, [newItem]);
        return app.library.setLibrary(merged).then(() => merged.length > items.length);
      })
      .then((added) => {
        return {
          captureUpdate: CaptureUpdateAction.EVENTUALLY,
          appState: {
            ...appState,
            toast: {
              message: added
                ? t("toast.addedToLibrary")
                : t("toast.alreadyInLibrary"),
            },
          },
        };
      })
      .catch((error) => {
        return {
          captureUpdate: CaptureUpdateAction.EVENTUALLY,
          appState: {
            ...appState,
            errorMessage: error.message,
          },
        };
      });
  },
  label: "labels.addToLibrary",
});
