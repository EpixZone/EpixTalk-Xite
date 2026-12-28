window.LockrViewer = (() => {
  "use strict";
  let current;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  // Only the signed xID photo slot is public by default. The avatar helper
  // waits for visibility and asks this reader's node for the pinned revision.
  function picture(href, caption, manual) {
    if (manual) {
      const show = element("button", "button button-small lockr-show", "Show image");
      show.type = "button";
      show.addEventListener("click", () => show.replaceWith(picture(href, caption)));
      return show;
    }
    const image = element("img", "lockr-picture lockr-media");
    const name = href.split("/").at(-2);
    image.alt = caption && caption !== href ? caption : "Profile picture for " + name;
    image.width = image.height = 256;
    image.addEventListener("error", () => {
      const message = "Image unavailable. Retry";
      const retry = element("button", "image-retry", typeof _ === "function" ? _(message) : message);
      retry.type = "button";
      retry.addEventListener("click", () => retry.replaceWith(picture(href, caption)));
      image.replaceWith(retry);
    }, { once: true });
    EpixAvatar.bind(image, href, 256);
    return image;
  }

  function card(href, caption, manualPictures) {
    if (LockrFile.isPicture(href)) return picture(href, caption, manualPictures);
    const file = LockrFile.parse(href);
    if (!file) return null;
    const panel = element("span", "lockr-card");
    const title = element("strong", "lockr-title", caption && caption !== href ? caption : "Epix Lockr file");
    const address = element("span", "lockr-address", file.address);
    const button = element("button", "button button-small lockr-toggle", "Preview file");
    button.type = "button";
    button.setAttribute("aria-expanded", "false");
    const link = element("a", "lockr-link", "Open in Lockr");
    link.href = window.Page?.localUrl?.(href) || "/" + file.address + "/?file=" + file.id;
    link.target = "_top";
    const actions = element("span", "lockr-actions");
    actions.append(button, link);
    const status = element("output", "lockr-status");
    const viewer = element("span", "lockr-viewer");
    panel.append(title, address, actions, status, viewer);
    const view = { panel, title, button, status, viewer, href, caption: title.textContent };
    reset(view);
    button.addEventListener("click", () => toggle(view));
    return panel;
  }

  function reset(view) {
    view.viewer.replaceChildren();
    view.button.setAttribute("aria-expanded", "false");
    view.button.textContent = "Preview file";
    view.title.textContent = view.caption;
    view.status.textContent = "EpixNet may ask for permission to read this Lockr. Only this file will be previewed.";
  }

  function close() {
    if (!current) return;
    const { view, controller } = current;
    current = null;
    controller.abort();
    reset(view);
  }

  async function toggle(view) {
    const wasOpen = current?.view === view;
    close();
    if (wasOpen || !view.panel.isConnected) return;
    const controller = new AbortController();
    current = { view, controller };
    view.button.setAttribute("aria-expanded", "true");
    view.button.textContent = "Close preview";
    view.status.textContent = "Checking access…";
    function fail(error) {
      if (controller.signal.aborted) return;
      close();
      view.status.textContent = error instanceof Error && !(error instanceof SyntaxError)
        ? error.message : "Could not load this file. Check your connection or open it in Lockr.";
    }
    try {
      const file = await LockrFile.open(view.href, Page.cmd.bind(Page), controller.signal);
      controller.signal.throwIfAborted();
      view.title.textContent = file.name;
      view.status.textContent = "Opening preview…";
      await LockrStream.open(file, view.viewer, view.status, fail);
    } catch (error) {
      fail(error);
    }
  }

  // Match whole pasted links only. Leave code samples, query strings and
  // surrounding punctuation untouched. Never rewrite attributes as HTML.
  function replaceLinks(node, manualPictures) {
    const text = node.data;
    // Let the two canonical parsers decide which complete tokens are valid.
    const pattern = /(?<![^\s([{"'“])epix:\/\/\S{1,384}(?=\s|$)/g;
    let start = 0;
    const pieces = [];
    for (const match of text.matchAll(pattern)) {
      const href = match[0].replace(/[.,!;:?)\]}"'”]+$/, "");
      const panel = card(href, null, manualPictures);
      if (!panel) continue;
      pieces.push(text.slice(start, match.index), panel);
      start = match.index + href.length;
    }
    if (pieces.length) node.replaceWith(...pieces, text.slice(start));
  }

  function mount(body, { manualPictures = false } = {}) {
    if (!body) return;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.data.includes("epix://") && !node.parentElement.closest("a, pre, code, .lockr-card")) nodes.push(node);
    }
    nodes.forEach(node => replaceLinks(node, manualPictures));
    for (const link of body.querySelectorAll('a[href^="epix://"]')) {
      if (link.closest("pre, code")) continue;
      const panel = card(link.getAttribute("href"), link.textContent, manualPictures);
      if (panel) link.replaceWith(panel);
    }
  }

  // Updates can remove or replace the body while a grant or read is pending.
  new MutationObserver(() => {
    if (current && !current.view.panel.isConnected) close();
  }).observe(document.body, { childList: true, subtree: true });
  window.addEventListener("pagehide", close);
  function closeIn(body) {
    if (current && body.contains(current.view.panel)) close();
  }
  return { mount, closeIn };
})();
