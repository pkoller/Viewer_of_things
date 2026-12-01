package app.viewerofthings;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.UriPermission;
import android.database.Cursor;
import android.net.Uri;
import android.graphics.Insets;
import android.os.Build;
import android.os.Bundle;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.view.WindowInsets;
import android.widget.FrameLayout;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.webkit.WebViewAssetLoader;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Hosts the web app (bundled in assets) in a WebView. It also
 *  - hands the page files that arrive through "Open with" (ACTION_VIEW) or "Share" (ACTION_SEND),
 *  - lets the page browse folders the user picked (Storage Access Framework) for the file panel.
 */
public class MainActivity extends Activity {
    private static final String HOST = "appassets.androidplatform.net";
    private static final String BASE = "https://" + HOST + "/";
    private static final int PICK_FILE = 1;
    private static final int PICK_FOLDER = 2;

    private WebView webView;
    private boolean pageReady = false;
    private Uri pendingUri;
    private ValueCallback<Uri[]> fileCallback;
    private String pendingFolderRequest;

    private final ExecutorService io = Executors.newFixedThreadPool(2);

    // Incoming files are served to the page at /incoming/<n> straight from their content URI.
    private final Map<String, Uri> incoming = new ConcurrentHashMap<>();
    private final AtomicInteger nextId = new AtomicInteger();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .setDomain(HOST)
                .addPathHandler("/incoming/", path -> stream(incoming.get(path)))
                // /doc/<tree>/<documentId>, both URL-safe base64: a file inside a picked folder.
                .addPathHandler("/doc/", path -> {
                    String[] parts = path.split("/");
                    if (parts.length != 2) return null;
                    try {
                        Uri tree = Uri.parse(unb64(parts[0]));
                        return stream(DocumentsContract.buildDocumentUriUsingTree(tree, unb64(parts[1])));
                    } catch (Exception e) {
                        return null;
                    }
                })
                .addPathHandler("/", new WebViewAssetLoader.AssetsPathHandler(this))
                .build();

        webView = new WebView(this);
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setUserAgentString(s.getUserAgentString() + " ViewerOfThingsAndroid");
        webView.addJavascriptInterface(new Bridge(), "AndroidBridge");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return loader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // Only the bundled app runs in here; anything else opens in the browser.
                if (HOST.equals(request.getUrl().getHost())) return false;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, request.getUrl()));
                } catch (ActivityNotFoundException ignored) {
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady = true;
                if (pendingUri != null) {
                    Uri u = pendingUri;
                    pendingUri = null;
                    sendToPage(u);
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                        .addCategory(Intent.CATEGORY_OPENABLE)
                        .setType("*/*");
                try {
                    startActivityForResult(pick, PICK_FILE);
                } catch (Exception e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }
        });

        // Android 15+ draws apps behind the status bar, camera cutout and gesture bar.
        // Keep the page inside the visible area by padding a container by those insets.
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(0xFF1B1D22);
        root.addView(webView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                Insets i = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(i.left, i.top, i.right, i.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        setContentView(root);
        handleIntent(getIntent());
        webView.loadUrl(BASE + "index.html");
    }

    private WebResourceResponse stream(Uri uri) {
        if (uri == null) return null;
        try {
            InputStream in = getContentResolver().openInputStream(uri);
            return new WebResourceResponse("application/octet-stream", null, in);
        } catch (Exception e) {
            return null;
        }
    }

    private static String unb64(String s) {
        return new String(Base64.decode(s, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP),
                StandardCharsets.UTF_8);
    }

    // ---------- "Open with" / "Share" ----------

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
    }

    private void handleIntent(Intent intent) {
        if (intent == null) return;
        Uri uri = null;
        if (Intent.ACTION_VIEW.equals(intent.getAction())) {
            uri = intent.getData();
        } else if (Intent.ACTION_SEND.equals(intent.getAction())) {
            uri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
        }
        if (uri == null) return;
        if (pageReady) sendToPage(uri);
        else pendingUri = uri;
    }

    private void sendToPage(Uri uri) {
        String id = String.valueOf(nextId.incrementAndGet());
        incoming.put(id, uri);
        String js = "window.openFromUrl && window.openFromUrl("
                + JSONObject.quote(BASE + "incoming/" + id) + ","
                + JSONObject.quote(displayName(uri)) + ")";
        webView.evaluateJavascript(js, null);
    }

    private String displayName(Uri uri) {
        try (Cursor c = getContentResolver().query(uri,
                new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst() && !c.isNull(0)) return c.getString(0);
        } catch (Exception ignored) {
        }
        String last = uri.getLastPathSegment();
        return last != null ? last : "model";
    }

    // ---------- Folder access for the file panel ----------

    /** Called from JavaScript; every call answers through window.__androidReply(id, result, error). */
    private class Bridge {
        @JavascriptInterface
        public void call(String id, String method, String argsJson) {
            if ("addRoot".equals(method)) {
                runOnUiThread(() -> pickFolder(id));
                return;
            }
            io.execute(() -> {
                try {
                    JSONObject args = new JSONObject(argsJson == null ? "{}" : argsJson);
                    Object result;
                    switch (method) {
                        case "roots":
                            result = roots();
                            break;
                        case "list":
                            result = list(Uri.parse(args.getString("tree")), args.getString("docId"));
                            break;
                        case "removeRoot":
                            getContentResolver().releasePersistableUriPermission(
                                    Uri.parse(args.getString("tree")), Intent.FLAG_GRANT_READ_URI_PERMISSION);
                            result = JSONObject.NULL;
                            break;
                        default:
                            throw new IllegalArgumentException("unknown method " + method);
                    }
                    reply(id, result, null);
                } catch (Exception e) {
                    reply(id, null, e.getMessage() != null ? e.getMessage() : e.toString());
                }
            });
        }
    }

    private void pickFolder(String requestId) {
        if (pendingFolderRequest != null) reply(pendingFolderRequest, JSONObject.NULL, null);
        pendingFolderRequest = requestId;
        try {
            startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), PICK_FOLDER);
        } catch (ActivityNotFoundException e) {
            pendingFolderRequest = null;
            reply(requestId, null, "this phone has no folder picker");
        }
    }

    private JSONArray roots() throws Exception {
        JSONArray out = new JSONArray();
        for (UriPermission p : getContentResolver().getPersistedUriPermissions()) {
            Uri tree = p.getUri();
            if (!p.isReadPermission() || !DocumentsContract.isTreeUri(tree)) continue;
            out.put(rootInfo(tree));
        }
        return out;
    }

    private JSONObject rootInfo(Uri tree) throws Exception {
        String docId = DocumentsContract.getTreeDocumentId(tree);
        String name = docId;
        Uri doc = DocumentsContract.buildDocumentUriUsingTree(tree, docId);
        try (Cursor c = getContentResolver().query(doc,
                new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst() && !c.isNull(0)) name = c.getString(0);
        } catch (Exception ignored) {
        }
        return new JSONObject().put("tree", tree.toString()).put("docId", docId).put("name", name);
    }

    /** Sub-folders and STL/3MF files directly inside a folder. */
    private JSONArray list(Uri tree, String docId) throws Exception {
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId);
        String[] cols = {
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE,
                DocumentsContract.Document.COLUMN_LAST_MODIFIED,
        };
        JSONArray out = new JSONArray();
        try (Cursor c = getContentResolver().query(children, cols, null, null, null)) {
            if (c == null) throw new IllegalStateException("folder is not readable");
            while (c.moveToNext()) {
                String name = c.getString(1);
                if (name == null || name.startsWith(".")) continue;
                boolean dir = DocumentsContract.Document.MIME_TYPE_DIR.equals(c.getString(2));
                String lower = name.toLowerCase(Locale.ROOT);
                if (!dir && !lower.endsWith(".stl") && !lower.endsWith(".3mf")) continue;
                JSONObject item = new JSONObject()
                        .put("docId", c.getString(0))
                        .put("name", name)
                        .put("dir", dir);
                if (!dir) {
                    item.put("size", c.isNull(3) ? JSONObject.NULL : c.getLong(3));
                    item.put("mtime", c.isNull(4) ? JSONObject.NULL : c.getLong(4));
                }
                out.put(item);
            }
        }
        return out;
    }

    private void reply(String id, Object result, String error) {
        String js = "window.__androidReply(" + JSONObject.quote(id) + ","
                + (result == null ? "null" : result.toString()) + ","
                + (error == null ? "null" : JSONObject.quote(error)) + ")";
        runOnUiThread(() -> webView.evaluateJavascript(js, null));
    }

    // ---------- Activity results ----------

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        Uri uri = (resultCode == RESULT_OK && data != null) ? data.getData() : null;

        if (requestCode == PICK_FILE && fileCallback != null) {
            fileCallback.onReceiveValue(uri != null ? new Uri[]{uri} : null);
            fileCallback = null;
        } else if (requestCode == PICK_FOLDER && pendingFolderRequest != null) {
            String id = pendingFolderRequest;
            pendingFolderRequest = null;
            if (uri == null) {
                reply(id, JSONObject.NULL, null);
                return;
            }
            io.execute(() -> {
                try {
                    // Keep access after the app restarts.
                    getContentResolver().takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    reply(id, rootInfo(uri), null);
                } catch (Exception e) {
                    reply(id, null, e.getMessage() != null ? e.getMessage() : e.toString());
                }
            });
        }
    }

    @Override
    protected void onDestroy() {
        io.shutdownNow();
        if (webView != null) webView.destroy();
        super.onDestroy();
    }
}
