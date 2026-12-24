using System.Text.Json;
using System.Text.Json.Serialization;

namespace Shopee.Sidecar.Rpc;

public static class JsonRpcErrorCodes
{
    public const int ParseError = -32700;
    public const int InvalidRequest = -32600;
    public const int MethodNotFound = -32601;
    public const int InvalidParams = -32602;
    public const int ServerError = -32000;
}

public sealed record JsonRpcError(int Code, string Message);

public sealed record JsonRpcResponse(
    string Jsonrpc,
    JsonElement? Id,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] object? Result = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] JsonRpcError? Error = null)
{
    public static JsonRpcResponse Success(JsonElement? id, object result)
        => new("2.0", id, Result: result, Error: null);

    public static JsonRpcResponse Failure(JsonElement? id, int code, string message)
        => new("2.0", id, Result: null, Error: new JsonRpcError(code, message));
}
