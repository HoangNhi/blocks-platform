using Blocks.SystemService.DTOs.CoreFeature.User.Dtos;
using Blocks.SystemService.Entities;
using Microsoft.IdentityModel.Tokens;
using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;

namespace Blocks.SystemService.Helpers
{
    public static class JWTHelper
    {
        public static string GenerateJwtToken(this IConfiguration Config, ModelUser User)
        {
            var tokenHandler = new JwtSecurityTokenHandler();
            var securityKey = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(Config["Jwt:Key"]));
            var credentials = new SigningCredentials(securityKey, SecurityAlgorithms.HmacSha256);

            var claims = new[] {
                new Claim(JwtRegisteredClaimNames.Name, User.Id.ToString()),
                new Claim(JwtRegisteredClaimNames.UniqueName, User.Username),
                new Claim(JwtRegisteredClaimNames.Email, User.Email),
                new Claim(JwtRegisteredClaimNames.Jti, Guid.NewGuid().ToString()),
                new Claim("role", User.RoleId.ToString()),
            };

            var token = new JwtSecurityToken(
                Config["Jwt:Issuer"],
                Config["Jwt:Audience"],
                claims,
                expires: DateTime.UtcNow.AddHours(int.Parse(Config["Jwt:Expiry"])),
                signingCredentials: credentials
            );

            return tokenHandler.WriteToken(token);
        }

        public const string TokenUseClaim = "token_use";
        public const string ServiceTokenUse = "service";
        public const string ScopeClaim = "scope";

        /// <summary>
        /// Service (machine) token: same issuer and signing key as user tokens, but a separate
        /// audience, a <c>token_use=service</c> marker, a space-separated <c>scope</c> claim
        /// (single string, OAuth 2.0 style) and a non-GUID <c>name</c> so actor-bound
        /// operations that require a user GUID reject it.
        /// </summary>
        public static (string Token, DateTimeOffset ExpiresAt) GenerateServiceJwtToken(
            this IConfiguration Config,
            string clientId,
            IEnumerable<string> scopes,
            string audience,
            TimeSpan lifetime)
        {
            var tokenHandler = new JwtSecurityTokenHandler();
            var securityKey = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(Config["Jwt:Key"]));
            var credentials = new SigningCredentials(securityKey, SecurityAlgorithms.HmacSha256);

            var now = DateTime.UtcNow;
            var expires = now.Add(lifetime);

            var claims = new[] {
                new Claim(JwtRegisteredClaimNames.Name, clientId),
                new Claim(TokenUseClaim, ServiceTokenUse),
                new Claim(ScopeClaim, string.Join(' ', scopes)),
                new Claim(JwtRegisteredClaimNames.Jti, Guid.NewGuid().ToString()),
                new Claim(JwtRegisteredClaimNames.Iat, new DateTimeOffset(now).ToUnixTimeSeconds().ToString(), ClaimValueTypes.Integer64),
            };

            var token = new JwtSecurityToken(
                Config["Jwt:Issuer"],
                audience,
                claims,
                notBefore: now,
                expires: expires,
                signingCredentials: credentials
            );

            // JWT exp has whole-second precision; report the value actually written.
            var expiresAt = DateTimeOffset.FromUnixTimeSeconds(new DateTimeOffset(token.ValidTo, TimeSpan.Zero).ToUnixTimeSeconds());
            return (tokenHandler.WriteToken(token), expiresAt);
        }

        public static RefreshToken GenerateRefreshToken(this IConfiguration Config, string ipAddress)
        {
            var refreshToken = new RefreshToken
            {
                Token = Convert.ToBase64String(RandomNumberGenerator.GetBytes(64)),
                ExpiresAt = DateTime.UtcNow.AddHours(double.Parse(Config["Jwt:ExpireRefreshToken"])),
                CreatedAt = DateTime.UtcNow,
                CreatedByIp = ipAddress
            };
            return refreshToken;
        }
    }
}
