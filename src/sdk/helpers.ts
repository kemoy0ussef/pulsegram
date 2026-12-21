import type {
  AskResult,
  MessageRecord,
  PromptRecord,
  ReceiverRecord,
  ReceiverTarget,
} from "../core/types.js";
import { createClient } from "./client.js";
import type {
  AskOptions,
  BroadcastFileOptions,
  BroadcastOptions,
  BroadcastResult,
  CancelAllPromptsResult,
  DeleteOptions,
  DownloadedFile,
  EditOptions,
  GetMessagesOptions,
  HubStatusResponse,
  ListPromptsOptions,
  MessageHandle,
  NotifyOptions,
  PulsegramClient,
  PulsegramClientConfig,
  RemoveReceiverResponse,
  SdkFileInput,
  SendFileOptions,
  SendOptions,
  WaitOptions,
} from "./types.js";

let defaultClient: PulsegramClient | null = null;
let defaultClientConfig: PulsegramClientConfig = {};

const getDefaultClient = (): PulsegramClient => {
  defaultClient ??= createClient(defaultClientConfig);
  return defaultClient;
};

export const configureDefaultClient = (
  config: PulsegramClientConfig
): PulsegramClient => {
  defaultClientConfig = config;
  defaultClient = createClient(config);
  return defaultClient;
};

export const resetDefaultClient = (): void => {
  defaultClient = null;
  defaultClientConfig = {};
};

export const notify = async (options: NotifyOptions): Promise<MessageHandle> =>
  await getDefaultClient().notify(options);

export const send = async (
  text: string,
  options: SendOptions
): Promise<MessageHandle> => await getDefaultClient().send(text, options);

export const broadcast = async (
  text: string,
  options: BroadcastOptions
): Promise<BroadcastResult> =>
  await getDefaultClient().broadcast(text, options);

export const sendFile = async (
  file: SdkFileInput,
  options: SendFileOptions
): Promise<MessageHandle> => await getDefaultClient().sendFile(file, options);

export const broadcastFile = async (
  file: SdkFileInput,
  options: BroadcastFileOptions
): Promise<BroadcastResult> =>
  await getDefaultClient().broadcastFile(file, options);

export const ask = async (
  question: string,
  options: AskOptions
): Promise<AskResult> => await getDefaultClient().ask(question, options);

export const waitForReply = async (
  target: string | number,
  options?: WaitOptions
): Promise<AskResult> => await getDefaultClient().waitForReply(target, options);

export const getReplies = async (
  telegramMessageId: number,
  options?: {
    readonly to?: ReceiverTarget | undefined;
    readonly allowUnreplied?: boolean | undefined;
  }
): Promise<MessageRecord[]> =>
  await getDefaultClient().getReplies(telegramMessageId, options);

export const getMessages = async (
  filter?: GetMessagesOptions
): Promise<MessageRecord[]> => await getDefaultClient().getMessages(filter);

export const editMessage = async (
  telegramMessageId: number,
  text: string,
  options: EditOptions
): Promise<void> => {
  await getDefaultClient().editMessage(telegramMessageId, text, options);
};

export const deleteMessage = async (
  telegramMessageId: number,
  options: DeleteOptions
): Promise<void> => {
  await getDefaultClient().deleteMessage(telegramMessageId, options);
};

export const listPrompts = async (
  filter?: ListPromptsOptions
): Promise<PromptRecord[]> => await getDefaultClient().listPrompts(filter);

export const cancelPrompt = async (promptId: string): Promise<PromptRecord> =>
  await getDefaultClient().cancelPrompt(promptId);

export const cancelAllPrompts = async (options?: {
  readonly to?: ReceiverTarget | undefined;
}): Promise<CancelAllPromptsResult> =>
  await getDefaultClient().cancelAllPrompts(options);

export const listReceivers = async (): Promise<ReceiverRecord[]> =>
  await getDefaultClient().listReceivers();

export const removeReceiver = async (
  target: ReceiverTarget
): Promise<RemoveReceiverResponse> =>
  await getDefaultClient().removeReceiver(target);

export const downloadFile = async (fileId: string): Promise<DownloadedFile> =>
  await getDefaultClient().downloadFile(fileId);

export const getStatus = async (): Promise<HubStatusResponse> =>
  await getDefaultClient().getStatus();
