// Stored public-form URLs are stable locators, not access grants.
export async function resolvePrivateDocumentUrl(supabase, fileUrl, bucket) {
  const url = new URL(fileUrl);
  const prefix = "/storage/v1/object/public/" + bucket + "/";
  if (url.origin !== new URL(supabase.supabaseUrl).origin || !url.pathname.startsWith(prefix)) {
    throw new Error("Unexpected document location");
  }
  const path = decodeURIComponent(url.pathname.slice(prefix.length));
  if (!path || path.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Invalid document path");
  const { data, error } = await supabase.storage.from(bucket).createSignedUrl(path, 300);
  if (error || !data?.signedUrl) throw new Error("Document access denied");
  return data.signedUrl;
}
export async function openPrivateDocument(supabase, fileUrl, bucket) {
  const win = window.open("about:blank", "_blank");
  if (!win) throw new Error("Popup blocked");
  try {
    win.opener = null;
    win.location.replace(await resolvePrivateDocumentUrl(supabase, fileUrl, bucket));
  } catch (error) {
    win.close();
    throw error;
  }
}
