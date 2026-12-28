declare module "mailparser" {
  export interface ParsedAddress {
    address: string;
  }
  export interface ParsedMailAttachment {
    filename?: string;
    contentType: string;
    content: Buffer;
  }
  export interface ParsedMail {
    from?: { text?: string };
    to?: string | Array<{ value: ParsedAddress[] }>;
    cc?: string | Array<{ value: ParsedAddress[] }>;
    bcc?: string | Array<{ value: ParsedAddress[] }>;
    subject?: string;
    messageId?: string;
    inReplyTo?: string;
    references?: string[];
    text?: string;
    html?: string;
    attachments: ParsedMailAttachment[];
  }
  export function simpleParser(input: Buffer, options?: { maxBodyLength?: number; skipHtmlToText?: boolean }): Promise<ParsedMail>;
}
