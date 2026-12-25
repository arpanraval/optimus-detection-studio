const SEPARATORS = /[,;\s]+/;
const COMPLETE_ID = /^(T\d{4}(\.\d{3})?|TA\d{4}|S\d{4}|G\d{4})$/i;

/**
 * Splits the MITRE ID field into IDs. While the user is still typing, an
 * unfinished last ID is left out so it is not looked up as an unknown one.
 */
export function readMitreIds(text: string, stillTyping: boolean): string[] {
  const tokens = text.split(SEPARATORS);
  // A trailing separator leaves an empty last token, so the ID before it is kept.
  if (stillTyping && !COMPLETE_ID.test(tokens[tokens.length - 1])) tokens.pop();
  return tokens.filter(Boolean);
}
