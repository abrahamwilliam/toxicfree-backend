from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    toxicfree_api_url: str = "http://127.0.0.1:3000"
    # Chat completions go directly to OpenRouter. Ollama remains optional for local embeddings only.
    openrouter_base_url: str = "https://openrouter.ai/api/v1"
    openrouter_api_key: str = ""
    openrouter_model: str = "qwen/qwen3.5-9b"
    chat_temperature: float = 0.2
    ollama_base_url: str = "http://127.0.0.1:11434"
    ollama_embedding_model: str = "nomic-embed-text"
    ollama_num_ctx: int = 4096
    ingredient_vector_path: str = "./data/ingredient_chroma"
    ingredient_rag_top_k: int = 5
    ingredient_rag_max_distance: float = 0.38
    parallel_search_enabled: bool = True
    parallel_api_key: str = ""
    parallel_search_mode: str = "fast"
    parallel_search_max_results: int = 5
    parallel_search_timeout: float = 12.0
    semantic_cache_enabled: bool = True
    semantic_cache_similarity: float = 0.96
    semantic_cache_ttl_seconds: int = 900
    openrouter_request_timeout: float = 120.0
    chat_database_path: str = "./data/toxicfree_chat.sqlite3"
    chat_max_history_messages: int = 8
    chat_max_message_chars: int = 6000
    chat_free_daily_questions: int = 5
    chat_premium_daily_questions: int = 100
    chat_cors_origins: str = "http://localhost:8081,http://localhost:19006"

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    @property
    def cors_origins(self) -> list[str]:
        return [origin.strip() for origin in self.chat_cors_origins.split(",") if origin.strip()]


settings = Settings()
