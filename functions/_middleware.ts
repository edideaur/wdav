// functions/_middleware.ts
// Handles OPTIONS at ANY path so Windows WebClient can probe the root
// before it even gets to /files/

export const onRequest: PagesFunction = async (context) => {
  if (context.request.method.toUpperCase() === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "DAV": "1, 2",
        "MS-Author-Via": "DAV",
        "Allow": "GET, HEAD, OPTIONS, PROPFIND",
        "Content-Length": "0",
      },
    });
  }
  return context.next();
};
