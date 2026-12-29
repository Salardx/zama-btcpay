using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;

namespace BTCPayServer.Plugins.Zama.Tests.Host;

/// <summary>An HTTP server on a free loopback port that answers JSON, one request at a time: the base of the tests' fakes.</summary>
internal abstract class LoopbackServer : IAsyncDisposable
{
    readonly HttpListener listener = new();
    readonly Task worker;
    volatile bool stopping;

    protected LoopbackServer()
    {
        var socket = new TcpListener(IPAddress.Loopback, 0);
        socket.Start();
        var port = ((IPEndPoint)socket.LocalEndpoint).Port;
        socket.Stop();
        Url = $"http://127.0.0.1:{port}/";
        listener.Prefixes.Add(Url);
        listener.Start();
        worker = Run();
    }

    public string Url { get; }

    /// <summary>The status and JSON body that answer <paramref name="request"/>, whose body is <paramref name="body"/>.</summary>
    protected abstract (int Status, string Json) Answer(HttpListenerRequest request, string body);

    /// <summary>Where <paramref name="request"/> is redirected to, or null.</summary>
    protected virtual string? Location(HttpListenerRequest request) => null;

    async Task Run()
    {
        while (!stopping)
        {
            HttpListenerContext context;
            try
            {
                context = await listener.GetContextAsync();
            }
            catch (Exception) when (stopping)
            {
                break;
            }
            try
            {
                using var reader = new StreamReader(context.Request.InputStream, Encoding.UTF8);
                var body = await reader.ReadToEndAsync();
                (int Status, string Json) reply;
                try
                {
                    reply = Answer(context.Request, body);
                }
                catch (Exception ex)
                {
                    // A fake that fails says why, so that the plugin's log in the test output names it.
                    reply = (500, new JsonObject { ["error"] = "fake_failed", ["message"] = ex.Message }.ToJsonString());
                }
                var bytes = Encoding.UTF8.GetBytes(reply.Json);
                context.Response.StatusCode = reply.Status;
                if (Location(context.Request) is { } location)
                    context.Response.Redirect(location);
                context.Response.ContentType = "application/json";
                await context.Response.OutputStream.WriteAsync(bytes);
            }
            catch (Exception) when (stopping)
            {
                break;
            }
            catch (Exception ex) when (ex is HttpListenerException or IOException)
            {
                // The client went away before the answer; the next request is served as usual.
            }
            finally
            {
                try
                {
                    context.Response.Close();
                }
                catch (Exception ex) when (ex is HttpListenerException or IOException or ObjectDisposedException)
                {
                    // Already closed by the client or the listener.
                }
            }
        }
    }

    public async ValueTask DisposeAsync()
    {
        stopping = true;
        listener.Stop();
        listener.Close();
        try
        {
            await worker.WaitAsync(TimeSpan.FromSeconds(5));
        }
        catch (Exception)
        {
            // The accept loop ends with the listener; nothing else to release.
        }
    }
}
