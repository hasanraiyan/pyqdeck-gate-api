import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createWorker, type Worker } from 'tesseract.js';
import { ensurePdfFile, imageCrop, parsePages, pdfImage, pdfInfo, pdfText } from './pdf';

const execFileAsync = promisify(execFile);

export interface IngestOptions {
  pages?: string;
  scale?: number;
  outdir?: string;
  conf?: number;
  ocr?: boolean;
  detect?: boolean;
  crop?: boolean;
  model?: string;
  onProgress?: (progress: {
    page: number;
    total: number;
    textLength: number;
    ocrLength?: number;
    detectionsCount?: number;
    cropsCount?: number;
    folder: string;
  }) => void;
}

export interface DetectionBox {
  index: number;
  box: [number, number, number, number];
  conf: number;
  class: string;
}

export interface IngestPageResult {
  page: number;
  folder: string;
  image: string;
  nativeText: string;
  ocrText?: string;
  detections: DetectionBox[];
  annotatedImage?: string;
  crops: string[];
}

export interface IngestResult {
  file: string;
  outdir: string;
  totalPages: number;
  processedPages: number;
  pages: IngestPageResult[];
}

export async function ingestPdf(
  fileOrUrl: string,
  opts: IngestOptions = {},
): Promise<IngestResult> {
  const localFile = await ensurePdfFile(fileOrUrl);
  const info = await pdfInfo(localFile);
  const selectedPages = parsePages(opts.pages, info.pages);

  const baseName = path.basename(localFile, path.extname(localFile));
  const outdir = opts.outdir ?? path.join('work', 'ingested', baseName);
  await mkdir(outdir, { recursive: true });

  const scale = opts.scale ?? 2;
  const confThreshold = opts.conf ?? 0.25;
  const runOcr = opts.ocr ?? true;
  const runDetect = opts.detect ?? true;
  const runCrop = opts.crop ?? true;
  const modelPath = opts.model ?? process.env.DIAGRAM_MODEL_PATH ?? 'D:/model/best.pt';

  // Extract all native text in one pass
  const nativeTexts = await pdfText(localFile, opts.pages);
  const nativeTextByPage = new Map(nativeTexts.map((item) => [item.page, item.text]));

  // Initialize Tesseract worker if OCR requested
  let worker: Worker | undefined;
  if (runOcr) {
    try {
      worker = await createWorker('eng');
    } catch (err) {
      console.warn(`[ingest] Warning: Failed to initialize Tesseract OCR: ${(err as Error).message}`);
    }
  }

  const results: IngestPageResult[] = [];

  try {
    for (let i = 0; i < selectedPages.length; i++) {
      const pageNum = selectedPages[i]!;
      const padPage = String(pageNum).padStart(2, '0');
      const pageFolder = path.join(outdir, `page-${padPage}`);
      await mkdir(pageFolder, { recursive: true });

      // 1. Render page image
      const pageImagePath = path.join(pageFolder, 'page.png');
      const renderRes = await pdfImage(localFile, {
        page: pageNum,
        scale,
        out: pageImagePath,
      });

      // 2. Native text
      const nativeText = nativeTextByPage.get(pageNum) ?? '';
      await writeFile(path.join(pageFolder, 'text.txt'), nativeText, 'utf8');

      // 3. OCR with Tesseract
      let ocrText: string | undefined;
      if (worker) {
        try {
          const ocrRes = await worker.recognize(pageImagePath);
          ocrText = ocrRes.data.text.trim();
          await writeFile(path.join(pageFolder, 'ocr.txt'), ocrText, 'utf8');
        } catch (err) {
          console.warn(`[ingest] OCR error on page ${pageNum}: ${(err as Error).message}`);
        }
      }

      // 4. Diagram detection with YOLO
      let detections: DetectionBox[] = [];
      let annotatedImage: string | undefined;
      const crops: string[] = [];

      if (runDetect && existsSync(path.resolve('scripts', 'detect_diagrams.py'))) {
        try {
          const annotatedOut = path.join(pageFolder, 'page_detected.png');
          const detectArgs = [
            path.resolve('scripts', 'detect_diagrams.py'),
            path.resolve(pageImagePath),
            '--conf',
            String(confThreshold),
            '--out',
            path.resolve(annotatedOut),
            '--json',
          ];
          if (existsSync(modelPath)) {
            detectArgs.push('--model', path.resolve(modelPath));
          }

          const { stdout } = await execFileAsync('python', detectArgs);
          const parsed = JSON.parse(stdout.trim());
          if (Array.isArray(parsed.detections)) {
            detections = parsed.detections;
          }
          if (parsed.annotatedImage && existsSync(parsed.annotatedImage)) {
            annotatedImage = parsed.annotatedImage;
          }
        } catch {
          // If python or model fails, continue without diagram detection for this page
        }
      }

      // 5. Save detections info (JSON and TXT)
      await writeFile(
        path.join(pageFolder, 'detections.json'),
        JSON.stringify(detections, null, 2),
        'utf8',
      );

      const detectionSummaryLines = [
        `Page: ${pageNum} (${renderRes.width}x${renderRes.height} px)`,
        `Detections: ${detections.length}`,
        '',
        ...detections.map(
          (d) =>
            `[#${d.index}] ${(d.conf * 100).toFixed(1)}% | box: [${d.box.join(', ')}] (${d.class})`,
        ),
      ];
      await writeFile(
        path.join(pageFolder, 'detections.txt'),
        detectionSummaryLines.join('\n'),
        'utf8',
      );

      // 6. Auto-crop detected candidate diagrams if requested
      if (runCrop && detections.length > 0) {
        const cropsDir = path.join(pageFolder, 'crops');
        await mkdir(cropsDir, { recursive: true });

        for (const det of detections) {
          const [x0, y0, x1, y1] = det.box;
          // Add 15px safe padding bounded by the page image dimensions
          const px0 = Math.max(0, Math.floor(x0 - 15));
          const py0 = Math.max(0, Math.floor(y0 - 15));
          const px1 = Math.min(renderRes.width, Math.ceil(x1 + 15));
          const py1 = Math.min(renderRes.height, Math.ceil(y1 + 15));

          const cropFile = path.join(cropsDir, `crop-${det.index}.png`);
          await imageCrop(pageImagePath, {
            clip: [px0, py0, px1, py1],
            out: cropFile,
          });
          crops.push(cropFile);
        }
      }

      const pageResult: IngestPageResult = {
        page: pageNum,
        folder: pageFolder,
        image: pageImagePath,
        nativeText,
        ocrText,
        detections,
        annotatedImage,
        crops,
      };

      results.push(pageResult);

      if (opts.onProgress) {
        opts.onProgress({
          page: pageNum,
          total: selectedPages.length,
          textLength: nativeText.length,
          ocrLength: ocrText?.length,
          detectionsCount: detections.length,
          cropsCount: crops.length,
          folder: pageFolder,
        });
      }
    }
  } finally {
    if (worker) {
      await worker.terminate();
    }
  }

  return {
    file: localFile,
    outdir,
    totalPages: info.pages,
    processedPages: results.length,
    pages: results,
  };
}
