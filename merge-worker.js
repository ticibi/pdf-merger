'use strict';

importScripts('./vendor/pdf-lib.min.js');

const MAX_PAGES = 500;
const MAX_IMAGE_PIXELS = 16_000_000;
const MAX_TOTAL_IMAGE_PIXELS = 32_000_000;
const MAX_IMAGE_SIDE = 8192;

function checkImageSize(width, height, remainingPixels) {
    const pixels = width * height;
    if (!Number.isSafeInteger(pixels) || width <= 0 || height <= 0 ||
        width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE || pixels > MAX_IMAGE_PIXELS) {
        throw new Error('image exceeds the 16-megapixel or 8,192-pixel side limit');
    }
    if (pixels > remainingPixels) throw new Error('batch exceeds the 32-megapixel image limit');
    return pixels;
}

function checkPng(bytes, remainingPixels) {
    const view = new DataView(bytes);
    if (view.byteLength < 33 || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) {
        throw new Error('invalid PNG header');
    }
    const pixels = checkImageSize(view.getUint32(16), view.getUint32(20), remainingPixels);

    // Reject animation before decoding. Animated PNGs can expand into many frames.
    for (let offset = 33; offset + 12 <= view.byteLength;) {
        const length = view.getUint32(offset);
        const type = view.getUint32(offset + 4);
        const end = offset + length + 12;
        if (end > view.byteLength) break;
        if (type === 0x6163544c || type === 0x6663544c || type === 0x66644154) {
            throw new Error('animated PNGs are unsupported');
        }
        if (type === 0x49454e44) {
            if (length === 0 && end === view.byteLength) return pixels;
            break;
        }
        offset = end;
    }
    throw new Error('invalid PNG chunk layout');
}

async function appendImage(doc, bytes, format, remainingPixels) {
    let image;
    let pixels;
    if (format === 'png') {
        pixels = checkPng(bytes, remainingPixels);
        image = await doc.embedPng(bytes);
    } else {
        // pdf-lib reads JPEG metadata and embeds the compressed bytes without decoding pixels.
        image = await doc.embedJpg(bytes);
        pixels = checkImageSize(image.width, image.height, remainingPixels);
    }

    const page = doc.addPage([612, 792]);
    const scale = Math.min(564 / image.width, 744 / image.height, 1);
    const { width, height } = image.scale(scale);
    page.drawImage(image, { x: (612 - width) / 2, y: (792 - height) / 2, width, height });
    return pixels;
}

async function appendPdf(doc, bytes) {
    const source = await PDFLib.PDFDocument.load(bytes, { throwOnInvalidObject: true });
    const pages = source.getPages();
    if (!pages.length) throw new Error('PDF has no pages');
    if (pages.length + doc.getPageCount() > MAX_PAGES) {
        throw new Error('batch exceeds the 500-page limit');
    }
    // The destination has a new catalog. Remove interactive entries from each
    // source page before copyPages follows references into the source document.
    for (const page of pages) {
        for (const key of ['Annots', 'AA', 'PresSteps', 'B']) {
            page.node.delete(PDFLib.PDFName.of(key));
        }
    }
    const copied = await doc.copyPages(source, source.getPageIndices());
    for (const page of copied) doc.addPage(page);
}

self.addEventListener('message', async ({ data: items }) => {
    try {
        const doc = await PDFLib.PDFDocument.create();
        const failed = [];
        let succeeded = 0;
        let imagePixels = 0;
        for (const { file, format } of items) {
            try {
                if (doc.getPageCount() >= MAX_PAGES) throw new Error('batch exceeds the 500-page limit');
                const bytes = await file.arrayBuffer();
                if (format === 'pdf') {
                    await appendPdf(doc, bytes);
                } else {
                    imagePixels += await appendImage(doc, bytes, format, MAX_TOTAL_IMAGE_PIXELS - imagePixels);
                }
                succeeded++;
            } catch (error) {
                const reason = error instanceof PDFLib.EncryptedPDFError ? 'encrypted PDF' :
                    error instanceof Error && /^(image exceeds|batch exceeds|invalid PNG|animated PNG|PDF has no pages)/.test(error.message)
                        ? error.message : 'unreadable file';
                failed.push(file.name + ' (' + reason + ')');
            }
        }
        if (!succeeded) {
            self.postMessage({ error: 'Could not merge any files. ' + failed.join(' · ') });
            return;
        }
        const bytes = await doc.save();
        self.postMessage({ bytes, succeeded, failed }, [bytes.buffer]);
    } catch {
        self.postMessage({ error: 'Could not save the merged PDF.' });
    }
}, { once: true });
