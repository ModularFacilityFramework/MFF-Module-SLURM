// The server's own message for a failed request, dates written day first.
import { dayFirstText } from '../dateText';

export function errorText(err) {
  const data = err && err.response && err.response.data;
  return dayFirstText((data && (data.message || data.error)) || (err && err.message) || 'Unknown error');
}
