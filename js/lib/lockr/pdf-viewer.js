"use strict";

const PdfViewer = (() => {
  const base = document.currentScript.src;
  const MiB = 1024 * 1024;
  const maxSide = 2048;
  const assets = new Map();

  // Classic local scripts work in both isolated and opaque xite frames. The
  // worker asset contains only the pinned PDF.js worker, never document bytes.
  function load(file, name) {
    if (!assets.has(file)) {
      assets.set(file, new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = new URL("vendor/" + file, base).href;
        script.onload = () => globalThis[name] ? resolve(globalThis[name]) : script.onerror();
        script.onerror = () => {
          assets.delete(file);
          script.remove();
          reject(new Error("Could not load the local PDF viewer. Check that this Xite has synced."));
        };
        document.head.append(script);
      }));
    }
    return assets.get(file);
  }

  // PDF.js can merge adjacent ranges. Deliver each request in one transferable
  // buffer while keeping every underlying read at or below the Lockr's limit.
  async function readRange(reader, begin, end, cancelled) {
    if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end) ||
        begin < 0 || begin >= end || end > reader.size) throw new Error("Invalid PDF byte range.");
    const merged = end - begin > MiB ? new Uint8Array(end - begin) : null;
    for (let start = begin; start < end; start += MiB) {
      if (cancelled()) return;
      const stop = Math.min(start + MiB, end);
      const bytes = await reader.read(start, stop);
      if (!(bytes instanceof Uint8Array) || bytes.length !== stop - start) throw new Error("Incomplete PDF data.");
      if (!merged) return bytes;
      merged.set(bytes, start - begin);
    }
    return merged;
  }

  async function open(container, reader, signal, onError) {
    if (signal.aborted) return;
    let port, worker, loading, rendering, workerUrl;
    let stopped = false, ready = false;
    const closed = Promise.withResolvers();
    const controls = document.createElement("div");
    controls.className = "actions pdf-controls";
    const previous = document.createElement("button");
    const next = document.createElement("button");
    previous.type = next.type = "button";
    previous.textContent = "Previous page";
    next.textContent = "Next page";
    previous.disabled = next.disabled = true;
    const status = document.createElement("span");
    status.className = "pdf-page";
    status.setAttribute("role", "status");
    status.textContent = "Opening PDF…";
    controls.append(previous, status, next);
    const canvas = document.createElement("canvas");
    canvas.className = "pdf-canvas";
    canvas.setAttribute("role", "img");
    canvas.hidden = true;
    container.replaceChildren(controls, canvas);

    function releaseWorker() {
      worker?.destroy();
      port?.terminate();
      worker = port = null;
    }

    function close() {
      if (stopped) return;
      stopped = true;
      closed.resolve();
      signal.removeEventListener("abort", close);
      previous.onclick = next.onclick = null;
      rendering?.cancel();
      canvas.width = canvas.height = 0;
      controls.remove();
      canvas.remove();
      if (workerUrl) URL.revokeObjectURL(workerUrl);
      // Interrupt an incomplete parser directly. While waiting for its first
      // range it cannot complete the document shutdown handshake reliably.
      if (!ready) return releaseWorker();
      // A failed worker cannot acknowledge PDF.js's asynchronous shutdown.
      const deadline = setTimeout(releaseWorker, 500);
      loading.destroy().catch(() => {}).finally(() => {
        clearTimeout(deadline);
        releaseWorker();
      });
    }

    function fail(error) {
      if (stopped) return;
      close();
      onError(error instanceof Error ? error : new Error("Could not render this PDF."));
    }
    signal.addEventListener("abort", close, { once: true });

    async function start() {
      if (!Number.isSafeInteger(reader.size) || reader.size <= 0 || reader.size > 256 * MiB) {
        throw new Error("Invalid PDF size.");
      }
      const [pdf, source] = await Promise.all([
        load("pdf.js", "pdfjsLib"), load("pdf-worker.js", "EpixPdfWorker")
      ]);
      if (stopped) return;
      workerUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      port = new Worker(workerUrl);
      port.onerror = () => fail(new Error("The local PDF worker failed to start or stopped unexpectedly."));
      worker = new pdf.PDFWorker({ port });
      const range = new pdf.PDFDataRangeTransport(reader.size, null);
      let cancelled = false;
      range.abort = () => { cancelled = true; };
      range.requestDataRange = async (begin, end) => {
        try {
          const bytes = await readRange(reader, begin, end, () => stopped || cancelled);
          if (!stopped && !cancelled) range.onDataRange(begin, bytes);
        } catch (error) {
          if (!cancelled) fail(error);
        }
      };

      // Use the PDF.js 6 parser and canvas renderer only. This build has no
      // eval-based font compiler. We never load its scripting sandbox.
      loading = pdf.getDocument({
        worker, range, rangeChunkSize: 65536, disableAutoFetch: true, disableStream: true,
        enableXfa: false, useWasm: false, useWorkerFetch: false, disableWorkerRendering: true,
        BinaryDataFactory: class {
          fetch() { return Promise.reject(new Error("External PDF resources are disabled.")); }
        },
        maxImageSize: 16 * MiB, canvasMaxAreaInBytes: 16 * MiB
      });
      const doc = await loading.promise;
      if (stopped) return;
      ready = true;
      let current = 0;
      async function show(number) {
        if (stopped || number < 1 || number > doc.numPages) return;
        previous.disabled = next.disabled = true;
        status.textContent = "Loading page " + number + "…";
        const page = await doc.getPage(number);
        if (stopped) return;
        const initial = page.getViewport({ scale: 1 });
        const width = Math.max(1024, container.clientWidth * (window.devicePixelRatio || 1));
        const scale = Math.min(width / initial.width, maxSide / Math.max(initial.width, initial.height));
        const viewport = page.getViewport({ scale });
        if (![viewport.width, viewport.height].every(n => n > 0 && n <= maxSide + 0.001)) {
          throw new Error("Invalid PDF page dimensions.");
        }
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        rendering = page.render({ canvas, viewport, annotationMode: pdf.AnnotationMode.DISABLE });
        await rendering.promise;
        if (stopped) return;
        rendering = null;
        page.cleanup();
        current = number;
        status.textContent = "Page " + current + " of " + doc.numPages;
        canvas.setAttribute("aria-label", status.textContent);
        canvas.hidden = false;
        previous.disabled = current === 1;
        next.disabled = current === doc.numPages;
      }
      previous.onclick = () => show(current - 1).catch(fail);
      next.onclick = () => show(current + 1).catch(fail);
      await show(1);
    }
    await Promise.race([closed.promise, start().catch(fail)]);
  }

  return { open };
})();
