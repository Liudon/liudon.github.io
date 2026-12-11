export async function onRequest(context) {
  const url = new URL(context.request.url);
  if (url.hostname === 'www.liudon.com') {
    url.hostname = 'liudon.com';
    url.protocol = 'https:';
    return new Response(null, {
      status: 301,
      headers: {
        Location: url.toString(),
        'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
      },
    });
  }
  return context.next();
}
