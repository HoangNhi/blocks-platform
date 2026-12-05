using Blocks.FileService;
using Blocks.FileService.Protos;
using Blocks.Shared.DTOs.Base;
using Grpc.Core;
using Grpc.Net.Client;
using Microsoft.AspNetCore.Builder;
using Microsoft.IdentityModel.Tokens;
using System.IdentityModel.Tokens.Jwt;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text;
using System.Text.Json;

/// <summary>
/// P04 T0: the KnowledgeHub worker's service token on a real FileService host.
/// Service token: PreviewFile/DeleteData only, KnowledgeHub namespace only.
/// User token: every operation behaves as before.
/// </summary>
internal static class ServiceIdentityChecks
{
    private const string JwtIssuer = "ServiceIdentityIssuer";
    private const string UserAudience = "ServiceIdentityUserAudience";
    private const string ServiceAudience = "ServiceIdentityInternalAudience";
    private const string JwtSecret = "service_identity_checks_signing_key_at_least_32_bytes!";
    private const string WorkerName = "knowledgehub-worker";
    private const string ReadScope = "knowledgehub.files.read";
    private const string DeleteScope = "knowledgehub.files.delete";

    internal static async Task RunAsync(Func<string, Func<Task>, Task> check)
    {
        await check("grpc_rpcs_declare_named_policies", () =>
        {
            var serviceType = typeof(Blocks.FileService.Services.Grpc.FileGrpcService);
            var classAuth = serviceType.GetCustomAttributes(typeof(Microsoft.AspNetCore.Authorization.AuthorizeAttribute), false)
                .Cast<Microsoft.AspNetCore.Authorization.AuthorizeAttribute>().ToArray();
            Require(classAuth.Length == 1 && classAuth[0].Policy == Blocks.FileService.Configs.FileAuthorizationPolicies.AuthenticatedOnly,
                "FileGrpcService keeps class-level authentication-only [Authorize]");
            Require(!serviceType.GetCustomAttributes(typeof(Microsoft.AspNetCore.Authorization.AllowAnonymousAttribute), true).Any(),
                "FileGrpcService is never [AllowAnonymous]");

            var expected = new Dictionary<string, string>
            {
                ["UploadData"] = Blocks.FileService.Configs.FileAuthorizationPolicies.UserOnly,
                ["UploadAvatar"] = Blocks.FileService.Configs.FileAuthorizationPolicies.UserOnly,
                ["PreviewFile"] = Blocks.FileService.Configs.FileAuthorizationPolicies.UserOrKnowledgeHubWorkerRead,
                ["DeleteData"] = Blocks.FileService.Configs.FileAuthorizationPolicies.UserOrKnowledgeHubWorkerDelete,
            };

            // Every RPC on the generated base must be overridden and carry its own named policy.
            var rpcNames = typeof(FileProto.FileProtoBase)
                .GetMethods(System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.DeclaredOnly)
                .Where(m => m.IsVirtual)
                .Select(m => m.Name)
                .ToArray();
            Require(rpcNames.OrderBy(n => n).SequenceEqual(expected.Keys.OrderBy(n => n)),
                $"RPC set changed ({string.Join(", ", rpcNames)}); add the new RPC here with its intended policy");

            foreach (var name in rpcNames)
            {
                var method = serviceType.GetMethod(name, System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.DeclaredOnly);
                Require(method != null, $"{name} is overridden by FileGrpcService");
                Require(!method!.GetCustomAttributes(typeof(Microsoft.AspNetCore.Authorization.AllowAnonymousAttribute), true).Any(), $"{name} is not [AllowAnonymous]");
                var auth = method.GetCustomAttributes(typeof(Microsoft.AspNetCore.Authorization.AuthorizeAttribute), false)
                    .Cast<Microsoft.AspNetCore.Authorization.AuthorizeAttribute>().ToArray();
                Require(auth.Length == 1 && !string.IsNullOrWhiteSpace(auth[0].Policy), $"{name} declares exactly one [Authorize] with a named policy");
                Require(auth[0].Policy == expected[name], $"{name} uses policy {expected[name]} (found {auth[0].Policy})");
            }

            return Task.CompletedTask;
        });

        var temporaryRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath()));
        var fixtureDir = Path.Combine(temporaryRoot, $"blocks-service-identity-check-{Guid.NewGuid():N}");
        var webDir = Path.Combine(fixtureDir, "wwwroot");
        var storageDir = Path.Combine(fixtureDir, "storage");
        Directory.CreateDirectory(webDir);
        Directory.CreateDirectory(storageDir);

        await using var auditResponder = await FileBoundaryChecks.EphemeralAuditResponder.StartAsync();
        var fileApp = FileServiceHost.Build(new[]
        {
            "--urls", "http://127.0.0.1:0",
            "--contentRoot", fixtureDir,
            "--webroot", webDir,
            "--FileStorage:RootPath", storageDir,
            "--GrpcClients:SystemService", auditResponder.Url,
            "--OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1",
            "--Jwt:Issuer", JwtIssuer,
            "--Jwt:Audience", UserAudience,
            "--Jwt:ServiceAudience", ServiceAudience,
            "--Jwt:Key", JwtSecret,
            "--Environment", "Production"
        });

        await fileApp.StartAsync();
        var baseUrl = fileApp.Urls.First();
        using var http = new HttpClient { BaseAddress = new Uri(baseUrl) };
        var grpcHttpClient = new HttpClient(new Grpc.Net.Client.Web.GrpcWebHandler(
            Grpc.Net.Client.Web.GrpcWebMode.GrpcWeb, new HttpClientHandler()) { HttpVersion = new Version(1, 1) })
        {
            DefaultRequestVersion = new Version(1, 1),
            DefaultVersionPolicy = HttpVersionPolicy.RequestVersionExact
        };
        using var channel = GrpcChannel.ForAddress(baseUrl, new GrpcChannelOptions { HttpClient = grpcHttpClient, DisposeHttpClient = true });
        var client = new FileRpc(channel.CreateCallInvoker());

        var actor = Guid.NewGuid();
        var userToken = CreateToken(UserAudience, new Claim("name", actor.ToString("D")), new Claim("unique_name", "si-user"));
        var workerToken = CreateWorkerToken();

        string WriteKnowledgeHubFile(string content)
        {
            var documentId = Guid.NewGuid().ToString("D");
            var fileName = $"{Guid.NewGuid():D}.txt";
            var dir = Path.Combine(storageDir, "Files", "KnowledgeHub", "Documents", documentId);
            Directory.CreateDirectory(dir);
            File.WriteAllText(Path.Combine(dir, fileName), content);
            return $"KnowledgeHub/Documents/{documentId}/{fileName}";
        }

        string WriteSystemAttachment(string content)
        {
            var relatedId = Guid.NewGuid().ToString("D");
            var fileName = $"{Guid.NewGuid():D}.txt";
            var dir = Path.Combine(storageDir, "Files", "System", "Attachments", relatedId);
            Directory.CreateDirectory(dir);
            File.WriteAllText(Path.Combine(dir, fileName), content);
            return $"System/Attachments/{relatedId}/{fileName}";
        }

        string ActivePath(string key) => Path.Combine(new[] { storageDir, "Files" }.Concat(key.Split('/')).ToArray());

        string WriteAvatar()
        {
            var name = $"{Guid.NewGuid():D}.png";
            var dir = Path.Combine(storageDir, "Avatars");
            Directory.CreateDirectory(dir);
            File.WriteAllBytes(Path.Combine(dir, name), TinyPng());
            return name;
        }

        async Task<StatusCode> RpcStatusAsync(Func<Task> call)
        {
            try
            {
                await call();
                return StatusCode.OK;
            }
            catch (RpcException ex)
            {
                return ex.StatusCode;
            }
        }

        async Task<BaseResponse?> StageAsync(string token, Guid folder, string fileName, byte[] bytes, string contentType)
        {
            using var multipart = new MultipartFormDataContent();
            var content = new ByteArrayContent(bytes);
            content.Headers.ContentType = new MediaTypeHeaderValue(contentType);
            multipart.Add(content, "files", fileName);
            multipart.Add(new StringContent(folder.ToString("D")), "FolderName");
            using var request = new HttpRequestMessage(HttpMethod.Post, "/api/UploadFile") { Content = multipart };
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            using var response = await http.SendAsync(request);
            Require(response.StatusCode == System.Net.HttpStatusCode.OK, "upload returns the HTTP 200 envelope");
            return JsonSerializer.Deserialize<BaseResponse>(await response.Content.ReadAsStringAsync());
        }

        Metadata Bearer(string token) => new() { { "Authorization", $"Bearer {token}" } };

        try
        {
            // ---------------- service token: allowed surface ----------------
            await check("service_token_reads_knowledgehub_file", async () =>
            {
                var key = WriteKnowledgeHubFile("knowledgehub bytes");
                var result = await client.PreviewFileAsync(new PreviewFileRequest { FileUrl = key }, Bearer(workerToken));
                Require(Encoding.UTF8.GetString(result.FileContent.ToByteArray()) == "knowledgehub bytes", "worker reads KnowledgeHub bytes");
            });

            await check("service_token_system_file_is_not_found", async () =>
            {
                var systemKey = WriteSystemAttachment("system bytes");
                var existing = await RpcStatusAsync(() => client.PreviewFileAsync(new PreviewFileRequest { FileUrl = systemKey }, Bearer(workerToken)).ResponseAsync);
                var missingSystemKey = $"System/Attachments/{Guid.NewGuid():D}/{Guid.NewGuid():D}.txt";
                var missing = await RpcStatusAsync(() => client.PreviewFileAsync(new PreviewFileRequest { FileUrl = missingSystemKey }, Bearer(workerToken)).ResponseAsync);
                var avatar = await RpcStatusAsync(() => client.PreviewFileAsync(new PreviewFileRequest { FileUrl = $"System/Avatar/{WriteAvatar()}" }, Bearer(workerToken)).ResponseAsync);
                var garbage = await RpcStatusAsync(() => client.PreviewFileAsync(new PreviewFileRequest { FileUrl = "../Temp/x.txt" }, Bearer(workerToken)).ResponseAsync);
                Require(existing == StatusCode.NotFound, $"existing System file is NotFound for worker (was {existing})");
                Require(missing == StatusCode.NotFound, "missing System file is NotFound for worker (same answer)");
                Require(avatar == StatusCode.NotFound, "avatar key is NotFound for worker");
                Require(garbage == StatusCode.NotFound, "malformed key is NotFound for worker");
                var missingKh = $"KnowledgeHub/Documents/{Guid.NewGuid():D}/{Guid.NewGuid():D}.txt";
                var missingKhStatus = await RpcStatusAsync(() => client.PreviewFileAsync(new PreviewFileRequest { FileUrl = missingKh }, Bearer(workerToken)).ResponseAsync);
                Require(missingKhStatus == StatusCode.NotFound, "missing KnowledgeHub file is NotFound");
            });

            await check("service_token_deletes_knowledgehub_file", async () =>
            {
                var key = WriteKnowledgeHubFile("to delete");
                var result = await client.DeleteDataAsync(new DeleteDataRequest { FilePaths = { key } }, Bearer(workerToken));
                Require(result.Success, "worker delete of KnowledgeHub key succeeds");
                Require(!File.Exists(ActivePath(key)), "KnowledgeHub file left active storage");
            });

            await check("service_token_delete_system_file_refused", async () =>
            {
                var systemKey = WriteSystemAttachment("keep me");
                var khKey = WriteKnowledgeHubFile("keep me too");
                var single = await RpcStatusAsync(() => client.DeleteDataAsync(new DeleteDataRequest { FilePaths = { systemKey } }, Bearer(workerToken)).ResponseAsync);
                var mixed = await RpcStatusAsync(() => client.DeleteDataAsync(new DeleteDataRequest { FilePaths = { khKey, systemKey } }, Bearer(workerToken)).ResponseAsync);
                Require(single == StatusCode.NotFound, $"worker delete of System key is NotFound (was {single})");
                Require(mixed == StatusCode.NotFound, "worker delete with any System key is NotFound");
                Require(File.Exists(ActivePath(systemKey)), "System file untouched");
                Require(File.Exists(ActivePath(khKey)), "mixed request refused as a whole; KnowledgeHub file untouched");
            });

            // ---------------- service token: refused everywhere else ----------------
            await check("service_token_refused_on_upload_data", async () =>
            {
                var status = await RpcStatusAsync(() => client.UploadDataAsync(new UploadDataRequest
                {
                    RelatedId = Guid.NewGuid().ToString("D"),
                    ServicePath = "KnowledgeHub",
                    FolderName = "Documents",
                    TempFolder = Guid.NewGuid().ToString("D")
                }, Bearer(workerToken)).ResponseAsync);
                Require(status == StatusCode.PermissionDenied, $"UploadData refuses worker (was {status})");
            });

            await check("service_token_refused_on_upload_avatar", async () =>
            {
                var status = await RpcStatusAsync(() => client.UploadAvatarAsync(new UploadAvatarRequest
                {
                    FolderUploadId = Guid.NewGuid().ToString("D")
                }, Bearer(workerToken)).ResponseAsync);
                Require(status == StatusCode.PermissionDenied, $"UploadAvatar refuses worker (was {status})");
            });

            await check("service_token_refused_on_http_controllers", async () =>
            {
                var avatar = WriteAvatar();
                using var avatarRequest = new HttpRequestMessage(HttpMethod.Get, $"/api/Avatar/{avatar}");
                avatarRequest.Headers.Authorization = new AuthenticationHeaderValue("Bearer", workerToken);
                using var avatarResponse = await http.SendAsync(avatarRequest);
                var avatarEnvelope = JsonSerializer.Deserialize<BaseResponse>(await avatarResponse.Content.ReadAsStringAsync());
                Require(avatarEnvelope is { Success: false, StatusCode: 403 }, "avatar controller refuses worker with 403 envelope");

                var folder = Guid.NewGuid();
                var uploadEnvelope = await StageAsync(workerToken, folder, "w.txt", new byte[] { 1, 2, 3 }, "text/plain");
                Require(uploadEnvelope is { Success: false, StatusCode: 403 }, "upload controller refuses worker with 403 envelope");
                var tempDir = Path.Combine(storageDir, "Temp");
                Require(!Directory.Exists(tempDir) ||
                        !Directory.EnumerateDirectories(tempDir, folder.ToString("D"), SearchOption.AllDirectories).Any(),
                    "nothing staged for worker");
            });

            // ---------------- token shape / audience ----------------
            await check("service_token_wrong_audience_rejected", async () =>
            {
                var key = WriteKnowledgeHubFile("aud");
                var otherAudience = CreateWorkerToken(audience: "SomeOtherAudience");
                var userAudienceWorker = CreateWorkerToken(audience: UserAudience);
                var serviceAudienceUser = CreateToken(ServiceAudience, new Claim("name", actor.ToString("D")));

                var s1 = await RpcStatusAsync(() => client.PreviewFileAsync(new PreviewFileRequest { FileUrl = key }, Bearer(otherAudience)).ResponseAsync);
                var s2 = await RpcStatusAsync(() => client.PreviewFileAsync(new PreviewFileRequest { FileUrl = key }, Bearer(userAudienceWorker)).ResponseAsync);
                var s3 = await RpcStatusAsync(() => client.UploadDataAsync(new UploadDataRequest
                {
                    RelatedId = Guid.NewGuid().ToString("D"), ServicePath = "System", FolderName = "Attachments", TempFolder = Guid.NewGuid().ToString("D")
                }, Bearer(serviceAudienceUser)).ResponseAsync);

                Require(s1 == StatusCode.Unauthenticated, $"unknown audience is unauthenticated (was {s1})");
                Require(s2 == StatusCode.PermissionDenied, $"service marker with user audience is refused (was {s2})");
                Require(s3 == StatusCode.PermissionDenied, $"user-shaped token with service audience is refused on user-only RPC (was {s3})");
            });

            await check("service_token_requires_matching_scope_and_client", async () =>
            {
                var key = WriteKnowledgeHubFile("scope");
                var readOnly = CreateWorkerToken(scope: ReadScope);
                var deleteOnly = CreateWorkerToken(scope: DeleteScope);
                var otherClient = CreateWorkerToken(name: "other-worker");

                var del = await RpcStatusAsync(() => client.DeleteDataAsync(new DeleteDataRequest { FilePaths = { key } }, Bearer(readOnly)).ResponseAsync);
                var read = await RpcStatusAsync(() => client.PreviewFileAsync(new PreviewFileRequest { FileUrl = key }, Bearer(deleteOnly)).ResponseAsync);
                var other = await RpcStatusAsync(() => client.PreviewFileAsync(new PreviewFileRequest { FileUrl = key }, Bearer(otherClient)).ResponseAsync);
                Require(del == StatusCode.PermissionDenied, "delete requires knowledgehub.files.delete");
                Require(read == StatusCode.PermissionDenied, "read requires knowledgehub.files.read");
                Require(other == StatusCode.PermissionDenied, "only knowledgehub-worker client is accepted");
                Require(File.Exists(ActivePath(key)), "file untouched by refused delete");
            });

            // ---------------- user token unchanged ----------------
            await check("user_token_unchanged_on_all_operations", async () =>
            {
                // PreviewFile: KnowledgeHub and System keys (no namespace restriction for users, as before).
                var khKey = WriteKnowledgeHubFile("user kh");
                var sysKey = WriteSystemAttachment("user sys");
                var kh = await client.PreviewFileAsync(new PreviewFileRequest { FileUrl = khKey }, Bearer(userToken));
                var sys = await client.PreviewFileAsync(new PreviewFileRequest { FileUrl = sysKey }, Bearer(userToken));
                Require(Encoding.UTF8.GetString(kh.FileContent.ToByteArray()) == "user kh", "user reads KnowledgeHub file");
                Require(Encoding.UTF8.GetString(sys.FileContent.ToByteArray()) == "user sys", "user reads System file");
                var malformed = await RpcStatusAsync(() => client.PreviewFileAsync(new PreviewFileRequest { FileUrl = "../Temp/x.txt" }, Bearer(userToken)).ResponseAsync);
                Require(malformed == StatusCode.InvalidArgument, $"user malformed key keeps InvalidArgument (was {malformed})");

                // DeleteData: System key still allowed for users.
                var deleted = await client.DeleteDataAsync(new DeleteDataRequest { FilePaths = { sysKey } }, Bearer(userToken));
                Require(deleted.Success && !File.Exists(ActivePath(sysKey)), "user deletes System file");

                // HTTP stage + gRPC UploadData finalize.
                var folder = Guid.NewGuid();
                var staged = await StageAsync(userToken, folder, "item.txt", new byte[] { 4, 5, 6 }, "text/plain");
                Require(staged?.Success == true, "user stages via HTTP controller");
                var finalized = await client.UploadDataAsync(new UploadDataRequest
                {
                    RelatedId = Guid.NewGuid().ToString("D"),
                    ServicePath = "System",
                    FolderName = "Attachments",
                    TempFolder = folder.ToString("D")
                }, Bearer(userToken));
                Require(finalized.Attachments.Count == 1, "user finalizes via UploadData");

                // HTTP stage + gRPC UploadAvatar.
                var avatarFolder = Guid.NewGuid();
                var stagedAvatar = await StageAsync(userToken, avatarFolder, "a.png", TinyPng(), "image/png");
                Require(stagedAvatar?.Success == true, "user stages avatar");
                var avatar = await client.UploadAvatarAsync(new UploadAvatarRequest { FolderUploadId = avatarFolder.ToString("D") }, Bearer(userToken));
                Require(avatar.NewImage.StartsWith("System/Avatar/", StringComparison.Ordinal), "user uploads avatar");

                // HTTP avatar controller.
                using var avatarRequest = new HttpRequestMessage(HttpMethod.Get, $"/api/Avatar/{Path.GetFileName(avatar.NewImage)}");
                avatarRequest.Headers.Authorization = new AuthenticationHeaderValue("Bearer", userToken);
                using var avatarResponse = await http.SendAsync(avatarRequest);
                Require(avatarResponse.StatusCode == System.Net.HttpStatusCode.OK &&
                        (await avatarResponse.Content.ReadAsByteArrayAsync()).SequenceEqual(TinyPng()), "user reads avatar over HTTP");

                // No token: unchanged 401 envelope / Unauthenticated.
                using var anonymous = await http.GetAsync($"/api/Avatar/{Path.GetFileName(avatar.NewImage)}");
                var anonymousEnvelope = JsonSerializer.Deserialize<BaseResponse>(await anonymous.Content.ReadAsStringAsync());
                Require(anonymousEnvelope is { Success: false, StatusCode: 401 }, "anonymous HTTP keeps 401 envelope");
                var anonymousGrpc = await RpcStatusAsync(() => client.PreviewFileAsync(new PreviewFileRequest { FileUrl = khKey }).ResponseAsync);
                Require(anonymousGrpc == StatusCode.Unauthenticated, "anonymous gRPC keeps Unauthenticated");
            });
        }
        finally
        {
            await auditResponder.DrainAsync(TimeSpan.FromSeconds(2));
            await fileApp.StopAsync();
            await fileApp.DisposeAsync();
            Require(Path.GetDirectoryName(Path.GetFullPath(fixtureDir)) == temporaryRoot, "Unsafe fixture cleanup path.");
            Directory.Delete(fixtureDir, recursive: true);
        }
    }

    /// <summary>Minimal client: FileService compiles file.proto as server-only.</summary>
    private sealed class FileRpc(CallInvoker invoker)
    {
        private static Method<TReq, TRes> M<TReq, TRes>(string name, Google.Protobuf.MessageParser<TReq> reqParser, Google.Protobuf.MessageParser<TRes> resParser)
            where TReq : class, Google.Protobuf.IMessage<TReq>
            where TRes : class, Google.Protobuf.IMessage<TRes> =>
            new(MethodType.Unary, "file.FileProto", name,
                Marshallers.Create(r => Google.Protobuf.MessageExtensions.ToByteArray(r), reqParser.ParseFrom),
                Marshallers.Create(r => Google.Protobuf.MessageExtensions.ToByteArray(r), resParser.ParseFrom));

        private static readonly Method<PreviewFileRequest, PreviewFileResponse> Preview = M("PreviewFile", PreviewFileRequest.Parser, PreviewFileResponse.Parser);
        private static readonly Method<DeleteDataRequest, DeleteDataResponse> Delete = M("DeleteData", DeleteDataRequest.Parser, DeleteDataResponse.Parser);
        private static readonly Method<UploadDataRequest, UploadDataResponse> Upload = M("UploadData", UploadDataRequest.Parser, UploadDataResponse.Parser);
        private static readonly Method<UploadAvatarRequest, UploadAvatarResponse> Avatar = M("UploadAvatar", UploadAvatarRequest.Parser, UploadAvatarResponse.Parser);

        public AsyncUnaryCall<PreviewFileResponse> PreviewFileAsync(PreviewFileRequest r, Metadata? h = null) => invoker.AsyncUnaryCall(Preview, null, new CallOptions(h), r);
        public AsyncUnaryCall<DeleteDataResponse> DeleteDataAsync(DeleteDataRequest r, Metadata? h = null) => invoker.AsyncUnaryCall(Delete, null, new CallOptions(h), r);
        public AsyncUnaryCall<UploadDataResponse> UploadDataAsync(UploadDataRequest r, Metadata? h = null) => invoker.AsyncUnaryCall(Upload, null, new CallOptions(h), r);
        public AsyncUnaryCall<UploadAvatarResponse> UploadAvatarAsync(UploadAvatarRequest r, Metadata? h = null) => invoker.AsyncUnaryCall(Avatar, null, new CallOptions(h), r);
    }

    private static string CreateWorkerToken(string audience = ServiceAudience, string scope = ReadScope + " " + DeleteScope, string name = WorkerName)
    {
        return CreateToken(audience,
            new Claim("name", name),
            new Claim("token_use", "service"),
            new Claim("scope", scope));
    }

    private static string CreateToken(string audience, params Claim[] claims)
    {
        var handler = new JwtSecurityTokenHandler();
        var descriptor = new SecurityTokenDescriptor
        {
            Subject = new ClaimsIdentity(claims),
            Expires = DateTime.UtcNow.AddMinutes(5),
            Issuer = JwtIssuer,
            Audience = audience,
            SigningCredentials = new SigningCredentials(
                new SymmetricSecurityKey(Encoding.UTF8.GetBytes(JwtSecret)),
                SecurityAlgorithms.HmacSha256Signature)
        };
        return handler.WriteToken(handler.CreateToken(descriptor));
    }

    private static byte[] TinyPng() => Convert.FromBase64String("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4S8AAAAASUVORK5CYII=");

    private static void Require(bool condition, string message)
    {
        if (!condition)
        {
            throw new InvalidOperationException(message);
        }
    }
}
