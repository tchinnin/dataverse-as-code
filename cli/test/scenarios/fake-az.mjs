// A fake Azure CLI. FAKE_AZ holds { accounts, fail }: a call that contains a word of `fail` is refused.
const args = process.argv.slice(2);
const { accounts, fail = [] } = JSON.parse(process.env.FAKE_AZ);
const refused = fail.find((word) => args.includes(word));
if (refused) {
  console.error(`ERROR: AADSTS50076: ${refused} refused`);
  process.exit(1);
}
const active = accounts.find((a) => a.isDefault);
const claims = Buffer.from(JSON.stringify({ upn: 'dev@contoso.com', tid: 'tenant-1' })).toString('base64url');
const answers = {
  show: active,
  list: accounts,
  'get-access-token': { accessToken: `header.${claims}.${args.slice(-4, -2).join('-').replace(/[^\w-]/g, '')}`, expires_on: 4102444800 },
};
console.log(JSON.stringify(answers[args[1]]));
