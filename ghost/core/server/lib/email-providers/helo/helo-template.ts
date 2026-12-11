import errors from '@tryghost/errors';
import {
  createRecipientVariables,
  getHtmlEscapedIds,
  type MessageFormat,
} from '../../mailgun/mailgun-recipient-variables';
import type { ReplacementDefinition } from '../sending';
import type { SendBroadcastRequest } from './helo-api';

/**
 * Ghost's content as a template in Helo's `simple` mode. That mode replaces a `{{ key }}`
 * placeholder only when the message's data has the key, does it once, and inserts the value
 * without escaping. Anything else, such as a post's own `{{ title }}` or `{% if %}`, is sent as
 * written.
 */
export type HeloSimpleTemplate = SendBroadcastRequest['template'] & {
  readonly mode: 'simple';
  readonly inlineStyles: false;
};

/** Ghost's content with a `{{ g_<id> }}` placeholder for each of its replacement tokens */
export function toSimpleTemplate(
  content: { subject: string; html: string; plaintext: string },
  definitions: ReadonlyArray<ReplacementDefinition>,
): HeloSimpleTemplate {
  return {
    subject: toPlaceholders(content.subject, definitions, 'subject'),
    html: toPlaceholders(content.html, definitions, 'html'),
    text: toPlaceholders(content.plaintext, definitions, 'plaintext'),
    mode: 'simple',
    // Helo would otherwise inline the CSS, which re-serializes Ghost's finished HTML
    inlineStyles: false,
  };
}

/**
 * Builds a recipient's placeholder values. An untrusted value also gets an HTML-escaped copy,
 * which only the HTML part points at, so each value is escaped exactly once, as for Mailgun.
 * Every recipient has a value for every id, `''` when empty, so no placeholder is left as written.
 */
export function createTemplateData(
  definitions: ReadonlyArray<ReplacementDefinition>,
): (replacements: ReadonlyArray<{ id: string; value: string }>) => Record<string, string> {
  const htmlEscapedIds = getHtmlEscapedIds(definitions);
  return (replacements) => {
    const data: Record<string, string> = {};
    for (const [id, value] of Object.entries(
      createRecipientVariables(replacements, htmlEscapedIds),
    )) {
      data[placeholderKey(id)] = String(value);
    }
    return data;
  };
}

function toPlaceholders(
  content: string,
  definitions: ReadonlyArray<ReplacementDefinition>,
  format: MessageFormat,
): string {
  for (const { id, token, trusted } of definitions) {
    const key = placeholderKey(format === 'html' && !trusted ? `${id}_html` : id);
    content = content.replace(token, () => `{{ ${key} }}`);
  }
  return content;
}

/**
 * Prefixed, so a post's own `{{ name }}` is never one of Ghost's placeholders. Helo's keys are
 * letters, digits, `_` and `-`.
 */
function placeholderKey(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new errors.IncorrectUsageError({
      message: `Replacement id "${id}" can't be a Helo placeholder`,
    });
  }
  return `g_${id}`;
}
