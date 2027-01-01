// Stands in for next/cache while a verify script runs the real save actions
// outside a web request, where refreshing a page would throw. Never used by the app.
module.exports = { revalidatePath() {}, revalidateTag() {}, refresh() {} };
