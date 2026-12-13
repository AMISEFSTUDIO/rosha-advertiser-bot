// Runs when a user blocks or unblocks the bot, so broadcasts skip blocked users.
// Logic lives in lib/bot/app.js.
import { handleMyChatMember } from '../lib/bot/app.js';

export default async function (myChatMemberUpdated, ctx) {
  return handleMyChatMember(myChatMemberUpdated, ctx);
}
