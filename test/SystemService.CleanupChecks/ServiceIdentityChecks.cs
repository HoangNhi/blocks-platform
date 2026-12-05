using System.IdentityModel.Tokens.Jwt;
using System.Security.Cryptography;
using System.Text;
using Blocks.SystemService.Protos;
using Blocks.SystemService.Services.CoreFeature.ServiceIdentity;
using Blocks.SystemService.Services.SystemGrpc;
using Grpc.Core;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Microsoft.IdentityModel.Tokens;

/// <summary>
/// P04 T0: service token issuance for the KnowledgeHub worker (DB-free, no listener).
/// </summary>
static class ServiceIdentityChecks
{
    internal const string ClientId = "knowledgehub-worker";
    internal const string Issuer = "systemservice-cleanup-checks";
    internal const string UserAudience = "systemservice-cleanup-checks";
    internal const string ServiceAudience = "systemservice-cleanup-checks-internal";
    internal static readonly string SigningKey = new('x', 64);

    // Test-only random secret, generated per run; never a real credential.
    internal static readonly string Secret = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));

    internal static string SecretSha256Hex(string secret) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(secret))).ToLowerInvariant();

    internal static Dictionary<string, string?> Configuration(string? serviceAudience = ServiceAudience, string? secretHash = null) => new()
    {
        ["Jwt:Key"] = SigningKey,
        ["Jwt:Issuer"] = Issuer,
        ["Jwt:Audience"] = UserAudience,
        ["Jwt:ServiceAudience"] = serviceAudience,
        ["ServiceClients:KnowledgeHubWorker:ClientId"] = ClientId,
        ["ServiceClients:KnowledgeHubWorker:SecretSha256"] = secretHash ?? SecretSha256Hex(Secret),
        ["ServiceClients:KnowledgeHubWorker:Scopes:0"] = "knowledgehub.files.read",
        ["ServiceClients:KnowledgeHubWorker:Scopes:1"] = "knowledgehub.files.delete",
    };

    internal static void RunContract()
    {
        var logs = new CapturingLoggerProvider();
        using var loggerFactory = LoggerFactory.Create(b => b.AddProvider(logs).SetMinimumLevel(LogLevel.Trace));

        ServiceTokenIssuer CreateIssuer(Dictionary<string, string?> values) =>
            new(new ConfigurationBuilder().AddInMemoryCollection(values).Build(), loggerFactory.CreateLogger<ServiceTokenIssuer>());

        var issuer = CreateIssuer(Configuration());
        // Only IssueServiceToken is exercised; it never touches the database or user service.
        var grpc = new SystemGrpcService(null!, null!, issuer);

        // --- valid credentials ---
        var before = DateTimeOffset.UtcNow;
        var response = grpc.IssueServiceToken(new IssueServiceTokenRequest { ClientId = ClientId, ClientSecret = Secret }, null!)
            .GetAwaiter().GetResult();
        var after = DateTimeOffset.UtcNow;

        Require(!string.IsNullOrEmpty(response.AccessToken), "service_token_valid_credentials_issue_token");

        var handler = new JwtSecurityTokenHandler { MapInboundClaims = false };
        var jwt = handler.ReadJwtToken(response.AccessToken);
        Require(jwt.Issuer == Issuer, "service_token_uses_user_token_issuer");
        Require(jwt.Audiences.SequenceEqual(new[] { ServiceAudience }), "service_token_audience_is_internal_service_audience_only");
        Require(jwt.Claims.Single(c => c.Type == "name").Value == ClientId, "service_token_name_is_knowledgehub_worker");
        Require(!Guid.TryParse(jwt.Claims.Single(c => c.Type == "name").Value, out _), "service_token_name_is_not_a_guid");
        Require(jwt.Claims.Single(c => c.Type == "token_use").Value == "service", "service_token_marker_claim");
        Require(jwt.Claims.Single(c => c.Type == "scope").Value == "knowledgehub.files.read knowledgehub.files.delete",
            "service_token_scope_is_space_separated_read_delete");
        Require(!jwt.Claims.Any(c => c.Type is "unique_name" or "email" or "role"), "service_token_has_no_user_claims");

        var lifetime = jwt.ValidTo - jwt.ValidFrom;
        Require(lifetime == TimeSpan.FromMinutes(5), $"service_token_lifetime_is_5_minutes (was {lifetime})");
        var exp = DateTimeOffset.FromUnixTimeSeconds(response.ExpiresAtUnixSeconds);
        Require(exp == new DateTimeOffset(jwt.ValidTo, TimeSpan.Zero), "service_token_expires_at_matches_exp_claim");
        Require(exp >= before.AddMinutes(5).AddSeconds(-1) && exp <= after.AddMinutes(5).AddSeconds(1), "service_token_expires_in_5_minutes_from_now");

        // Signed with the same key/issuer: validates for the service audience...
        var serviceParams = new TokenValidationParameters
        {
            ValidIssuer = Issuer,
            ValidAudience = ServiceAudience,
            IssuerSigningKey = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(SigningKey)),
            ClockSkew = TimeSpan.Zero
        };
        handler.ValidateToken(response.AccessToken, serviceParams, out _);

        // ...but never for the user audience (cannot be replayed against user APIs).
        var userParams = serviceParams.Clone();
        userParams.ValidAudience = UserAudience;
        var userRejected = false;
        try { handler.ValidateToken(response.AccessToken, userParams, out _); }
        catch (SecurityTokenInvalidAudienceException) { userRejected = true; }
        Require(userRejected, "service_token_rejected_for_user_audience");

        // --- unknown client and wrong secret: same failure ---
        var unknown = ExpectUnauthenticated(grpc, "unknown-client", Secret);
        var wrong = ExpectUnauthenticated(grpc, ClientId, Secret + "x");
        var empty = ExpectUnauthenticated(grpc, ClientId, "");
        var caseVariant = ExpectUnauthenticated(grpc, ClientId.ToUpperInvariant(), Secret);
        Require(unknown.StatusCode == wrong.StatusCode && unknown.Detail == wrong.Detail,
            "service_token_unknown_client_and_wrong_secret_same_failure");
        Require(empty.Detail == unknown.Detail && caseVariant.Detail == unknown.Detail, "service_token_empty_or_case_variant_same_failure");

        // --- misconfiguration fails closed with the same failure ---
        var sameAudience = new SystemGrpcService(null!, null!, CreateIssuer(Configuration(serviceAudience: UserAudience)));
        Require(ExpectUnauthenticated(sameAudience, ClientId, Secret).Detail == unknown.Detail, "service_token_refused_when_service_audience_equals_user_audience");
        var noAudience = new SystemGrpcService(null!, null!, CreateIssuer(Configuration(serviceAudience: null)));
        Require(ExpectUnauthenticated(noAudience, ClientId, Secret).Detail == unknown.Detail, "service_token_refused_without_service_audience");
        var noHash = new SystemGrpcService(null!, null!, CreateIssuer(Configuration(secretHash: "")));
        Require(ExpectUnauthenticated(noHash, ClientId, Secret).Detail == unknown.Detail, "service_token_refused_when_client_has_no_secret_hash");

        // --- secrets and tokens never logged ---
        Require(logs.Messages.Count > 0, "issuer logs were captured");
        Require(!logs.Messages.Any(m => m.Contains(Secret, StringComparison.Ordinal) || m.Contains(response.AccessToken, StringComparison.Ordinal)),
            "service_token_secret_and_token_never_logged");
        Require(!logs.Messages.Any(m => m.Contains("unknown-client", StringComparison.Ordinal)), "service_token_presented_client_id_not_logged");

        Console.WriteLine("Service token issuance checks passed.");
    }

    private static Status ExpectUnauthenticated(SystemGrpcService grpc, string clientId, string secret)
    {
        try
        {
            grpc.IssueServiceToken(new IssueServiceTokenRequest { ClientId = clientId, ClientSecret = secret }, null!)
                .GetAwaiter().GetResult();
        }
        catch (RpcException ex) when (ex.StatusCode == StatusCode.Unauthenticated)
        {
            return ex.Status;
        }

        throw new InvalidOperationException($"Assertion failed: expected Unauthenticated for client '{clientId}'");
    }

    private static void Require(bool condition, string name)
    {
        if (!condition)
        {
            throw new InvalidOperationException($"Assertion failed: {name}");
        }
    }

    private sealed class CapturingLoggerProvider : ILoggerProvider
    {
        public List<string> Messages { get; } = new();

        public ILogger CreateLogger(string categoryName) => new CapturingLogger(Messages);

        public void Dispose() { }

        private sealed class CapturingLogger(List<string> messages) : ILogger
        {
            public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
            public bool IsEnabled(LogLevel logLevel) => true;

            public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
            {
                lock (messages)
                {
                    messages.Add(formatter(state, exception) + " " + exception);
                }
            }
        }
    }
}
