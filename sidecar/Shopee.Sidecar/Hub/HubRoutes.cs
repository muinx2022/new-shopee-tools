namespace Shopee.Sidecar.Hub;

/// <summary>
/// Hub API route constants matching <c>Shopee.Core.Coordination.HubRoutes</c>.
/// </summary>
public static class HubRoutes
{
    public const string Health = "/health";
    public const string MachineHeartbeat = "/machines/heartbeat";
    public const string AccountsReserve = "/accounts/reserve";
    public const string AccountsRelease = "/accounts/release";
    public const string AccountsHeartbeat = "/accounts/heartbeat";
    public const string OrdersConfig = "/orders-config";
    public const string SellerShops = "/api/seller-shops";
    public const string SellerShopOrdersShops = "/api/seller-shops/orders-shops";
    public const string SellerShopPendingDeleteRequests = "/api/seller-shops/pending-delete-requests";
    public const string HarvestedProductsBatch = "/api/harvested-products/batch";
    public const string HarvestedProductsKnown = "/api/harvested-products/known";
    public const string HarvestedProductsStats = "/api/harvested-products/stats";
    public const string HarvestedProductsByItems = "/api/harvested-products/by-items";
    public const string PublicMedia = "/api/media";
    public const string SourceImages = "/api/source-images";
    public const string SourceImagesMissing = "/api/source-images/missing";
    public const string SourceImagesLinks = "/api/source-images/links";
    public const string SourceImagesLinksBatch = "/api/source-images/links-batch";
    public const string SourceImagesStats = "/api/source-images/stats";
    public const string PublicSourceImage = "/api/v";
    public const string ProductsBySkus = "/products/by-skus";
    public const string ProductsMarkSoldBySku = "/products/mark-sold-by-sku";
    public const string OrdersPush = "/api/orders/push";
    public const string OrdersStats = "/api/orders/stats";
    public const string OrdersShopVisit = "/api/orders/shop-visit";
    public const string OrdersSlip = "/api/orders/slip";
    public const string OrdersPickupAlerts = "/api/orders/pickup-alerts";
    public const string OrdersPickupAlertsUpsert = "/api/orders/pickup-alerts/upsert";
    public const string OrdersPickupAlertsDismiss = "/api/orders/pickup-alerts/dismiss";
    public const string OrdersAccounts = "/orders/accounts";
    public const string OrdersAccountsDirectory = "/orders/accounts/directory";
    public const string OrdersCommandsAck = "/orders/commands/ack";
    public const string KmProfiles = "/orders/km";
    public const string Manifest = "/manifest";
    public const string Files = "/files/";
}
