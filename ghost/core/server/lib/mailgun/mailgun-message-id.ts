export const normalizeMailgunMessageId = (mailgunMessageId: string): string => {
  return mailgunMessageId.trim().replace(/^<|>$/g, '');
};
