// Only the configured photo slot can display without a source grant.
window.SharedFiles = window.EpixFiles.create({
  frame: () => window.Page,
  links: window.EpixFrame.links,
  // Pin the installed viewer release. A post cannot select executable code.
  pdfViewer: {
    address: "epix18ketw9pqv0lyu9qfclfqf3qmsvge8d9655a8lkhzqxckc0hjvd2qfnkx2a",
    pins: {
      "pdf-viewer.js": "ca8406b1f03e211ecbb383b9c285a9b5870a843df9114d53092633344f7bdfbc",
      "vendor/pdf.js": "52d62fc5ae5700e65484b4d2aa43284617c8cfce4ff98aaa32362d2c054087e2",
      "vendor/pdf-worker.js": "28d71bd468b34dcba0c000b11bff61406697ad12148634090111a117faab9549"
    }
  },
  inlineImage: {
    accepts: window.EpixAvatar.isProfilePicture,
    bind: window.EpixAvatar.bind
  }
});
