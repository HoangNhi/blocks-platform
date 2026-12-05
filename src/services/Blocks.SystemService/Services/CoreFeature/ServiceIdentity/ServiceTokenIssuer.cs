using AutoDependencyRegistration.Attributes;
using Blocks.SystemService.Helpers;
using System.Security.Cryptography;
using System.Text;

namespace Blocks.SystemService.Services.CoreFeature.ServiceIdentity
{
    public sealed record ServiceTokenResult(string AccessToken, DateTimeOffset ExpiresAt);

    public interface IServiceTokenIssuer
    {
        /// <summary>
        /// Returns a service token for valid client credentials, or null for an unknown
        /// client, a wrong secret or a disabled/misconfigured client. Callers must map
        /// every null to the same failure so the outcome does not reveal which case it was.
        /// </summary>
        ServiceTokenResult? TryIssue(string? clientId, string? clientSecret);
    }

    /// <summary>
    /// Issues short-lived service tokens from client credentials registered in configuration.
    ///
    /// Configuration (one entry per client under <c>ServiceClients</c>):
    ///   ServiceClients:KnowledgeHubWorker:ClientId      = knowledgehub-worker
    ///   ServiceClients:KnowledgeHubWorker:Scopes        = ["knowledgehub.files.read", "knowledgehub.files.delete"]
    ///   ServiceClients:KnowledgeHubWorker:SecretSha256  = lowercase/uppercase hex SHA-256 of the UTF-8 secret (secret store only)
    ///   Jwt:ServiceAudience                             = internal audience, must differ from Jwt:Audience
    ///
    /// The plain secret is never stored, logged or returned.
    /// </summary>
    [RegisterClassAsTransient]
    public sealed class ServiceTokenIssuer : IServiceTokenIssuer
    {
        public const string ServiceClientsSection = "ServiceClients";
        public const string ServiceAudienceKey = "Jwt:ServiceAudience";
        public static readonly TimeSpan TokenLifetime = TimeSpan.FromMinutes(5);

        private const int MaxClientIdLength = 128;
        private const int MaxSecretLength = 512;
        private static readonly byte[] DummyHash = new byte[SHA256.HashSizeInBytes];

        private readonly IConfiguration _configuration;
        private readonly ILogger<ServiceTokenIssuer> _logger;

        public ServiceTokenIssuer(IConfiguration configuration, ILogger<ServiceTokenIssuer> logger)
        {
            _configuration = configuration;
            _logger = logger;
        }

        public ServiceTokenResult? TryIssue(string? clientId, string? clientSecret)
        {
            if (string.IsNullOrEmpty(clientId) || clientId.Length > MaxClientIdLength ||
                string.IsNullOrEmpty(clientSecret) || clientSecret.Length > MaxSecretLength)
            {
                return Reject();
            }

            var client = FindClient(clientId);

            // Always hash and compare, even for an unknown client, so both failures cost the same.
            var presentedHash = SHA256.HashData(Encoding.UTF8.GetBytes(clientSecret));
            var expectedHash = client?.SecretHash ?? DummyHash;
            var secretMatches = CryptographicOperations.FixedTimeEquals(presentedHash, expectedHash);

            if (client == null || !secretMatches)
            {
                return Reject();
            }

            var userAudience = _configuration["Jwt:Audience"];
            var serviceAudience = _configuration[ServiceAudienceKey];
            if (string.IsNullOrWhiteSpace(serviceAudience) ||
                string.Equals(serviceAudience, userAudience, StringComparison.Ordinal))
            {
                // A service token must never be valid for user APIs.
                _logger.LogError("Service token issuance is not configured: {Key} is missing or equals the user audience.", ServiceAudienceKey);
                return Reject();
            }

            var (token, expiresAt) = _configuration.GenerateServiceJwtToken(
                client.ClientId, client.Scopes, serviceAudience, TokenLifetime);

            _logger.LogInformation("Issued service token for client {ClientId}, expires {ExpiresAt:O}.", client.ClientId, expiresAt);
            return new ServiceTokenResult(token, expiresAt);
        }

        private ServiceTokenResult? Reject()
        {
            // Never log the presented client id or secret: both are attacker-controlled input.
            _logger.LogWarning("Service token request rejected.");
            return null;
        }

        private RegisteredClient? FindClient(string clientId)
        {
            foreach (var section in _configuration.GetSection(ServiceClientsSection).GetChildren())
            {
                var configuredId = section["ClientId"];
                if (string.IsNullOrEmpty(configuredId) || !string.Equals(configuredId, clientId, StringComparison.Ordinal))
                {
                    continue;
                }

                var hashHex = section["SecretSha256"];
                byte[] hash;
                try
                {
                    hash = string.IsNullOrWhiteSpace(hashHex) ? [] : Convert.FromHexString(hashHex.Trim());
                }
                catch (FormatException)
                {
                    hash = [];
                }

                var scopes = section.GetSection("Scopes").Get<string[]>()?
                    .Where(s => !string.IsNullOrWhiteSpace(s) && !s.Contains(' '))
                    .Distinct(StringComparer.Ordinal)
                    .ToArray() ?? [];

                if (hash.Length != SHA256.HashSizeInBytes || scopes.Length == 0)
                {
                    // Client registered but disabled (no secret hash or no scopes configured).
                    _logger.LogWarning("Service client {ClientId} is registered without a valid secret hash or scopes.", configuredId);
                    return null;
                }

                return new RegisteredClient(configuredId, hash, scopes);
            }

            return null;
        }

        private sealed record RegisteredClient(string ClientId, byte[] SecretHash, string[] Scopes);
    }
}
