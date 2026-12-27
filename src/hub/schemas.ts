import { z } from "zod";

import {
  buildCustomInlineKeyboard,
  MAX_INLINE_BUTTON_LABEL_LENGTH,
  MAX_INLINE_BUTTONS_PER_ROW,
} from "../bot/buttons.js";
import { EXTENSION_ACTION_ID_PATTERN } from "../telegram/callback.js";

export const AlertLevelSchema = z.enum([
  "info",
  "success",
  "warn",
  "error",
  "critical",
]);

export const PromptButtonSchema = z.object({
  label: z.string().min(1).max(64),
  value: z.string().min(1).max(256),
});

export const InlineButtonSpecSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("action"),
    label: z.string().trim().min(1).max(MAX_INLINE_BUTTON_LABEL_LENGTH),
    actionId: z.string().regex(EXTENSION_ACTION_ID_PATTERN),
    payload: z.string().optional(),
  }),
  z.object({
    kind: z.literal("url"),
    label: z.string().trim().min(1).max(MAX_INLINE_BUTTON_LABEL_LENGTH),
    url: z.string().trim().min(1),
  }),
]);

export const InlineButtonsRowsSchema = z
  .array(z.array(InlineButtonSpecSchema).min(1).max(MAX_INLINE_BUTTONS_PER_ROW))
  .min(1)
  .superRefine((rows, ctx) => {
    try {
      buildCustomInlineKeyboard(rows);
    } catch (error) {
      ctx.addIssue({
        code: "custom",
        message:
          error instanceof Error ? error.message : "Invalid inlineButtons",
      });
    }
  });

export const ReceiverTargetSchema = z.union([
  z.number().int().positive(),
  z.string().min(1).max(64),
]);

const validateTargetFields = (
  data: {
    readonly to?: number | string | readonly (number | string)[] | undefined;
    readonly all?: boolean | undefined;
  },
  ctx: z.RefinementCtx
): void => {
  const hasTo = data.to !== undefined;
  const hasAll = data.all === true;
  if (!hasTo && !hasAll) {
    ctx.addIssue({
      code: "custom",
      message: 'Specify either "to" (user ID / @username) or "all: true".',
    });
  } else if (hasTo && hasAll) {
    ctx.addIssue({
      code: "custom",
      message: 'Cannot specify both "to" and "all: true".',
    });
  }
};

const validateButtonExclusivity = (
  data: {
    readonly buttons?: readonly unknown[] | undefined;
    readonly inlineButtons?: readonly unknown[] | undefined;
  },
  ctx: z.RefinementCtx
): void => {
  if (
    data.buttons !== undefined &&
    data.buttons.length > 0 &&
    data.inlineButtons !== undefined
  ) {
    ctx.addIssue({
      code: "custom",
      message: 'Cannot specify both "buttons" and "inlineButtons".',
    });
  }
};

export const SendMessageBodySchema = z
  .object({
    to: z
      .union([ReceiverTargetSchema, z.array(ReceiverTargetSchema).min(1)])
      .optional(),
    all: z.boolean().optional(),
    text: z.string().min(1),
    level: AlertLevelSchema.optional(),
    title: z.string().optional(),
    source: z.string().optional(),
    fields: z.record(z.string(), z.string()).optional(),
    silent: z.boolean().optional(),
    force: z.boolean().optional(),
    dedupeKey: z.string().min(1).max(256).optional(),
    cooldownMs: z.number().int().min(0).optional(),
    buttons: z.array(PromptButtonSchema).max(32).optional(),
    inlineButtons: InlineButtonsRowsSchema.optional(),
    ttlMs: z.number().int().min(100).optional(),
    allowUnreplied: z.boolean().optional(),
    editOnClose: z.boolean().optional(),
    oversizeMode: z.enum(["chunk", "document"]).optional(),
    oversizeFilename: z.string().min(1).max(128).optional(),
    replyToMessageId: z.number().int().positive().optional(),
  })
  .superRefine(validateTargetFields)
  .superRefine(validateButtonExclusivity);

export const SendFileJsonBodySchema = z
  .object({
    to: z
      .union([ReceiverTargetSchema, z.array(ReceiverTargetSchema).min(1)])
      .optional(),
    all: z.boolean().optional(),
    filePath: z.string().min(1),
    kind: z.enum(["photo", "document"]).default("document"),
    filename: z.string().min(1).max(255).optional(),
    mimeType: z.string().min(1).max(128).optional(),
    caption: z.string().optional(),
    level: AlertLevelSchema.optional(),
    source: z.string().optional(),
    silent: z.boolean().optional(),
    force: z.boolean().optional(),
    dedupeKey: z.string().min(1).max(256).optional(),
    cooldownMs: z.number().int().min(0).optional(),
    buttons: z.array(PromptButtonSchema).max(32).optional(),
    inlineButtons: InlineButtonsRowsSchema.optional(),
    ttlMs: z.number().int().min(100).optional(),
    allowUnreplied: z.boolean().optional(),
    editOnClose: z.boolean().optional(),
    replyToMessageId: z.number().int().positive().optional(),
  })
  .superRefine(validateTargetFields)
  .superRefine(validateButtonExclusivity);

export const EditMessageBodySchema = z.object({
  to: ReceiverTargetSchema.optional(),
  text: z.string().min(1),
  parseMode: z.enum(["HTML", "MarkdownV2", "Markdown"]).nullable().optional(),
  inlineButtons: InlineButtonsRowsSchema.optional(),
});

export const CreatePromptBodySchema = z.object({
  to: ReceiverTargetSchema,
  text: z.string().min(1),
  source: z.string().optional(),
  buttons: z.array(PromptButtonSchema).max(32).optional(),
  ttlMs: z.number().int().min(100).optional(),
  allowUnreplied: z.boolean().optional(),
  editOnClose: z.boolean().optional(),
  correlationId: z.string().min(1).max(256).optional(),
  silent: z.boolean().optional(),
});

export type SendMessageBody = z.infer<typeof SendMessageBodySchema>;
export type SendFileJsonBody = z.infer<typeof SendFileJsonBodySchema>;
export type EditMessageBody = z.infer<typeof EditMessageBodySchema>;
export type CreatePromptBody = z.infer<typeof CreatePromptBodySchema>;
