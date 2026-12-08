import { t } from "../i18n";

import type { ExcalidrawProps, UIAppState } from "../types";

/**
 * The fork's native libraries door (the owner: "I don't like the user
 * needing to go to an external site just to get libraries — we want to
 * integrate that entire libraries.excalidraw.com site into a native
 * padify interface"). Upstream rendered an <a> straight to
 * libraries.excalidraw.com in a new tab; this build dispatches
 * `padify:open-library-browser` on the document instead — the same bus
 * the export and shortcuts rows ride — and the app's own library browser
 * modal (src/editor/drawing/library-browser.ts) answers it with the
 * catalog, previews and one-press install, inside the site. Same class,
 * same label: the vendor's own scss keeps styling it. The legacy props
 * (theme, id, libraryReturnUrl) are accepted and ignored so every
 * upstream call site renders unchanged.
 */
const LibraryMenuBrowseButton = (_props: {
  libraryReturnUrl: ExcalidrawProps["libraryReturnUrl"];
  theme: UIAppState["theme"];
  id: string;
}) => {
  return (
    <button
      type="button"
      className="library-menu-browse-button"
      onClick={() => {
        // document, not window — the app's bridge lives there (the same
        // bus padify:open-export rides).
        document.dispatchEvent(new CustomEvent("padify:open-library-browser"));
      }}
    >
      {t("labels.libraries")}
    </button>
  );
};

export default LibraryMenuBrowseButton;
