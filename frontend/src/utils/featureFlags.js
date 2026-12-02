// Kiểm tra cờ tính năng theo gói cước (Fail-Closed: mặc định false nếu thiếu user hoặc featureFlags)
export function hasFeatureFlag(user, featureKey) {
  if (!user || !user.featureFlags || typeof user.featureFlags !== 'object') return false
  return user.featureFlags[featureKey] === true
}
