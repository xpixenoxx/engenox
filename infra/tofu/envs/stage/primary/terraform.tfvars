gcp_project_id = "engenox-stage"
gcp_project_number = "106347015643"
region = "asia-south1"

# GKE - smaller for quota
gke_data_node_machine_type = "e2-standard-2"
gke_data_node_min_count = 1
gke_data_node_max_count = 2

# Cloudflare
cloudflare_account_id = "0246fb31ab2959d61406ac7accdd9687"
cloudflare_zone_id = "79f5f61c11975cd23f37dd7b8942936e"
# Set cloudflare_api_token via TF_VAR_cloudflare_api_token (never commit real API tokens)
