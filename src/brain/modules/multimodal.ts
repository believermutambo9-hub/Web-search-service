import type {
  BrainSubmodule,
  ModalityKind,
  MultimodalAnalysisOutput,
  MultimodalAttachment,
  MultimodalItemInspection,
  SubmoduleContext,
  SubmoduleKind,
  SubmoduleResult,
} from '../types.ts';

function classifyModality(mimeType: string, name: string): ModalityKind {
  const mime = mimeType.toLowerCase();
  const lowerName = name.toLowerCase();

  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  if (mime === 'application/pdf' || /\.(pdf|docx?|rtf)$/i.test(lowerName)) return 'document';
  if (mime === 'text/csv' || /\.(csv|tsv)$/i.test(lowerName)) return 'tabular';
  if (
    /\.(ts|tsx|js|jsx|py|go|rs|java|cpp|c|sql|sh|yaml|yml)$/i.test(lowerName) ||
    mime.includes('javascript') ||
    mime.includes('typescript')
  ) {
    return 'code';
  }
  if (mime === 'application/json' || lowerName.endsWith('.json')) {
    return 'tabular';
  }
  return 'text';
}

function inspectBinaryHeader(dataBase64: string, mimeType: string): {
  sizeBytes: number;
  validSignature: boolean;
  detectedFormat: string;
} {
  const buf = Buffer.from(dataBase64, 'base64');
  const sizeBytes = buf.byteLength;
  if (sizeBytes < 4) {
    return { sizeBytes, validSignature: false, detectedFormat: 'truncated' };
  }

  const hex4 = buf.subarray(0, 4).toString('hex').toLowerCase();
  const ascii4 = buf.subarray(0, 4).toString('ascii');
  const mime = mimeType.toLowerCase();

  if (hex4 === '89504e47') return { sizeBytes, validSignature: mime.includes('png') || mime.startsWith('image/'), detectedFormat: 'PNG' };
  if (hex4.startsWith('ffd8ff')) return { sizeBytes, validSignature: mime.includes('jpeg') || mime.includes('jpg') || mime.startsWith('image/'), detectedFormat: 'JPEG' };
  if (ascii4 === 'GIF8') return { sizeBytes, validSignature: mime.includes('gif') || mime.startsWith('image/'), detectedFormat: 'GIF' };
  if (ascii4 === 'RIFF') {
    const sub = buf.subarray(8, 12).toString('ascii');
    if (sub === 'WEBP') return { sizeBytes, validSignature: mime.startsWith('image/'), detectedFormat: 'WEBP' };
    if (sub === 'WAVE') return { sizeBytes, validSignature: mime.startsWith('audio/'), detectedFormat: 'WAV' };
    return { sizeBytes, validSignature: true, detectedFormat: `RIFF/${sub}` };
  }
  if (ascii4 === '%PDF') return { sizeBytes, validSignature: mime.includes('pdf'), detectedFormat: 'PDF' };
  if (ascii4.startsWith('ID3') || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) {
    return { sizeBytes, validSignature: mime.startsWith('audio/'), detectedFormat: 'MP3' };
  }
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    return { sizeBytes, validSignature: mime.startsWith('video/') || mime.startsWith('audio/'), detectedFormat: 'MP4/ISOBMFF' };
  }

  return { sizeBytes, validSignature: true, detectedFormat: mimeType || 'binary' };
}

function inspectTextAttachment(att: MultimodalAttachment, modality: ModalityKind): {
  sizeBytes: number;
  detectedFormat: string;
  summary: string;
  extractedMetadata: Record<string, unknown>;
} {
  const text = att.text ?? '';
  const sizeBytes = Buffer.byteLength(text, 'utf8');
  const lines = text.split(/\r?\n/);

  if (modality === 'tabular' && (att.mimeType === 'application/json' || att.name.toLowerCase().endsWith('.json'))) {
    try {
      const parsed = JSON.parse(text);
      const isArr = Array.isArray(parsed);
      const keys = isArr
        ? parsed[0] && typeof parsed[0] === 'object'
          ? Object.keys(parsed[0] as Record<string, unknown>).slice(0, 12)
          : []
        : parsed && typeof parsed === 'object'
          ? Object.keys(parsed as Record<string, unknown>).slice(0, 12)
          : [];
      return {
        sizeBytes,
        detectedFormat: 'JSON',
        summary: isArr
          ? `JSON array with ${parsed.length} item(s)${keys.length ? ` (keys: ${keys.join(', ')})` : ''}.`
          : `JSON object with ${keys.length} top-level key(s).`,
        extractedMetadata: { isArray: isArr, rowCount: isArr ? parsed.length : 1, columns: keys },
      };
    } catch {
      return {
        sizeBytes,
        detectedFormat: 'Invalid JSON',
        summary: `Malformed JSON text (${sizeBytes} bytes).`,
        extractedMetadata: { validJson: false },
      };
    }
  }

  if (modality === 'tabular') {
    const nonEmpty = lines.filter((l) => l.trim().length > 0);
    const headers = nonEmpty[0]?.split(',').map((c) => c.trim()).slice(0, 16) ?? [];
    return {
      sizeBytes,
      detectedFormat: 'CSV/Tabular',
      summary: `Tabular dataset with ${Math.max(0, nonEmpty.length - 1)} row(s) and ${headers.length} column(s): ${headers.join(', ')}.`,
      extractedMetadata: { rowCount: Math.max(0, nonEmpty.length - 1), columns: headers },
    };
  }

  if (modality === 'code') {
    const symbols = text.match(/(?:function|class|interface|type|export\s+(?:async\s+)?function|def)\s+([A-Za-z0-9_]+)/g) ?? [];
    return {
      sizeBytes,
      detectedFormat: 'Source Code',
      summary: `${lines.length} line(s) of source code (${symbols.length} top-level declaration(s) detected).`,
      extractedMetadata: { lineCount: lines.length, declarationCount: symbols.length },
    };
  }

  return {
    sizeBytes,
    detectedFormat: 'Plain Text',
    summary: `Text document (${lines.length} line(s), ${sizeBytes} bytes).`,
    extractedMetadata: { lineCount: lines.length, charCount: text.length },
  };
}

/**
 * Engine 8 — Multimodal Intelligence Engine:
 * Profiles text, images, audio, speech, video, PDFs, code, and structured tabular data,
 * validates binary headers and RBAC `multimodal:read` permissions, and guides model routing.
 */
export class MultimodalModule implements BrainSubmodule {
  readonly kind: SubmoduleKind = 'multimodal';
  readonly name = 'Multimodal';
  readonly description =
    'Profiles image, audio, video, PDF, code, and tabular attachments with signature & schema validation.';
  readonly version = '2.0.0';
  enabled = true;

  private attachmentsProcessed = 0;

  inspectAttachments(
    attachments: MultimodalAttachment[] | undefined,
    permissionsGranted: Set<string>
  ): MultimodalAnalysisOutput {
    const list = attachments ?? [];
    const permissionAuthorized =
      permissionsGranted.has('*') || permissionsGranted.has('multimodal:read');
    const warnings: string[] = [];

    if (list.length > 0 && !permissionAuthorized) {
      warnings.push('Attachments provided without "multimodal:read" permission scope.');
    }

    const items: MultimodalItemInspection[] = list.map((att) => {
      const modality = classifyModality(att.mimeType, att.name);
      if (att.dataBase64) {
        const bin = inspectBinaryHeader(att.dataBase64, att.mimeType);
        if (!bin.validSignature) {
          warnings.push(`Attachment "${att.name}" header did not cleanly match MIME "${att.mimeType}".`);
        }
        return {
          name: att.name,
          mimeType: att.mimeType,
          modality,
          sizeBytes: bin.sizeBytes,
          validSignature: bin.validSignature,
          detectedFormat: bin.detectedFormat,
          summary: `${bin.detectedFormat} binary (${Math.round(bin.sizeBytes / 1024)} KB)`,
          extractedMetadata: { binaryEncoded: true },
        };
      }

      const txt = inspectTextAttachment(att, modality);
      return {
        name: att.name,
        mimeType: att.mimeType,
        modality,
        sizeBytes: txt.sizeBytes,
        validSignature: true,
        detectedFormat: txt.detectedFormat,
        summary: txt.summary,
        extractedMetadata: txt.extractedMetadata,
      };
    });

    const modalitiesDetected = Array.from(new Set(items.map((i) => i.modality)));
    const requiresMultimodalModel = modalitiesDetected.some(
      (m) => m === 'image' || m === 'audio' || m === 'video' || m === 'document'
    );

    return {
      totalAttachments: list.length,
      modalitiesDetected,
      requiresMultimodalModel,
      permissionAuthorized,
      items,
      warnings,
    };
  }

  async execute(context: SubmoduleContext): Promise<SubmoduleResult> {
    const start = Date.now();
    const analysis = this.inspectAttachments(
      context.task.attachments,
      context.permissionsGranted
    );
    context.multimodalAnalysis = analysis;
    this.attachmentsProcessed += analysis.totalAttachments;

    return {
      module: this.kind,
      cycle: context.cycle,
      status: 'completed',
      summary:
        analysis.totalAttachments === 0
          ? 'No multimodal attachments attached; text & structured payload pipeline active.'
          : `Profiled ${analysis.totalAttachments} attachment(s) across [${analysis.modalitiesDetected.join(', ')}]${
              analysis.requiresMultimodalModel ? ' (multimodal-capable model required)' : ''
            }.`,
      data: { ...analysis },
      durationMs: Date.now() - start,
      confidence: analysis.warnings.length === 0 ? 0.96 : 0.78,
    };
  }

  getState(): Record<string, unknown> {
    return {
      attachmentsProcessed: this.attachmentsProcessed,
    };
  }

  reset(): void {
    this.attachmentsProcessed = 0;
  }
}
