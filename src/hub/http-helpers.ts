import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { createValidationError } from "../core/errors.js";

export const MAX_JSON_BODY_BYTES = 1024 * 1024;
export const MAX_MULTIPART_BODY_BYTES = 55 * 1024 * 1024;

export const sendJson = (
  res: ServerResponse,
  statusCode: number,
  payload: unknown
): void => {
  if (res.writableEnded) {
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body, "utf-8"),
  });
  res.end(body);
};

export const sendError = (
  res: ServerResponse,
  statusCode: number,
  code: string,
  message: string
): void => {
  sendJson(res, statusCode, { error: { code, message } });
};

export const verifyBearerToken = (
  authHeader: string | undefined,
  expectedSecret: string
): boolean => {
  if (authHeader === undefined) {
    return false;
  }
  const prefix = "Bearer ";
  if (!authHeader.startsWith(prefix)) {
    return false;
  }
  const provided = authHeader.slice(prefix.length).trim();
  const providedBuf = Buffer.from(provided, "utf-8");
  const expectedBuf = Buffer.from(expectedSecret, "utf-8");
  if (providedBuf.byteLength !== expectedBuf.byteLength) {
    return false;
  }
  return timingSafeEqual(providedBuf, expectedBuf);
};

export const readRawBody = async (
  req: IncomingMessage,
  maxBytes: number
): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.byteLength;
    if (total > maxBytes) {
      throw createValidationError(
        `Request body exceeds limit of ${String(maxBytes)} bytes`
      );
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks);
};

export const readJsonBody = async (req: IncomingMessage): Promise<unknown> => {
  const raw = await readRawBody(req, MAX_JSON_BODY_BYTES);
  if (raw.byteLength === 0) {
    return {};
  }
  try {
    return JSON.parse(raw.toString("utf-8")) as unknown;
  } catch (error) {
    throw createValidationError("Invalid JSON request body", { cause: error });
  }
};

export const parseIntParam = (raw: string | undefined): number | null => {
  if (raw === undefined || !/^\d+$/u.test(raw)) {
    return null;
  }
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
};

export const parseBoolQuery = (
  raw: string | null,
  defaultValue: boolean
): boolean => {
  if (raw === null) {
    return defaultValue;
  }
  const lower = raw.toLowerCase();
  if (lower === "true" || lower === "1") {
    return true;
  }
  if (lower === "false" || lower === "0") {
    return false;
  }
  return defaultValue;
};

export interface MultipartFilePart {
  readonly filename: string;
  readonly mimeType: string;
  readonly data: Buffer;
}

export interface ParsedMultipartForm {
  readonly fields: ReadonlyMap<string, string>;
  readonly files: ReadonlyMap<string, MultipartFilePart>;
}

const BOUNDARY_PATTERN =
  /boundary=(?:"(?<quoted>[^"]+)"|(?<unquoted>[^;\s]+))/iu;
const DISPOSITION_NAME_PATTERN = /\bname="(?<name>[^"]+)"/iu;
const DISPOSITION_FILENAME_STAR_PATTERN =
  /\bfilename\*=(?:UTF-8|utf-8)''(?<encoded>[^;\r\n]+)/u;
const DISPOSITION_FILENAME_PATTERN = /\bfilename="(?<filename>[^"]*)"/iu;

const extractPartFilename = (headerText: string): string | null => {
  const starMatch = DISPOSITION_FILENAME_STAR_PATTERN.exec(headerText);
  const encoded = starMatch?.groups?.encoded?.trim();
  if (encoded !== undefined && encoded.length > 0) {
    try {
      return decodeURIComponent(encoded);
    } catch {
      return encoded;
    }
  }
  const plainMatch = DISPOSITION_FILENAME_PATTERN.exec(headerText);
  if (plainMatch === null) {
    return null;
  }
  const rawFilename = plainMatch.groups?.filename;
  return rawFilename !== undefined && rawFilename.length > 0
    ? rawFilename
    : "attachment.bin";
};

const parseMultipartPart = (
  partBuf: Buffer,
  headerSep: Buffer,
  fields: Map<string, string>,
  files: Map<string, MultipartFilePart>
): void => {
  const sepIdx = partBuf.indexOf(headerSep);
  if (sepIdx === -1) {
    return;
  }

  const headerText = partBuf.subarray(0, sepIdx).toString("utf-8");
  const contentBuf = partBuf.subarray(sepIdx + headerSep.byteLength);
  const fieldName = DISPOSITION_NAME_PATTERN.exec(headerText)?.groups?.name;
  if (fieldName === undefined) {
    return;
  }

  const filename = extractPartFilename(headerText);
  if (filename === null) {
    fields.set(fieldName, contentBuf.toString("utf-8"));
    return;
  }

  const contentTypeLine = headerText
    .split("\r\n")
    .find((line) => line.toLowerCase().startsWith("content-type:"));
  const mimeType =
    contentTypeLine?.slice("content-type:".length).trim() ??
    "application/octet-stream";
  files.set(fieldName, {
    filename,
    mimeType,
    data: contentBuf,
  });
};

export const parseMultipartFormData = (
  rawBody: Buffer,
  contentType: string
): ParsedMultipartForm => {
  const boundaryMatch = BOUNDARY_PATTERN.exec(contentType);
  const boundary =
    boundaryMatch?.groups?.quoted ?? boundaryMatch?.groups?.unquoted;
  if (boundary === undefined || boundary.length === 0) {
    throw createValidationError("Missing multipart/form-data boundary");
  }

  const delimiter = Buffer.from(`--${boundary}`, "utf-8");
  const headerSep = Buffer.from("\r\n\r\n", "utf-8");
  const fields = new Map<string, string>();
  const files = new Map<string, MultipartFilePart>();

  let offset = rawBody.indexOf(delimiter);
  while (offset !== -1) {
    const partStart = offset + delimiter.byteLength;
    if (rawBody.subarray(partStart, partStart + 2).toString("utf-8") === "--") {
      break;
    }

    const nextOffset = rawBody.indexOf(delimiter, partStart);
    if (nextOffset === -1) {
      break;
    }

    const trimmedStart =
      rawBody[partStart] === 0x0d && rawBody[partStart + 1] === 0x0a
        ? partStart + 2
        : partStart;
    const trimmedEnd =
      rawBody[nextOffset - 2] === 0x0d && rawBody[nextOffset - 1] === 0x0a
        ? nextOffset - 2
        : nextOffset;

    parseMultipartPart(
      rawBody.subarray(trimmedStart, trimmedEnd),
      headerSep,
      fields,
      files
    );
    offset = nextOffset;
  }

  return { fields, files };
};
