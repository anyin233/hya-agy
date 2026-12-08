//! hya-agy: Gemini and the other Antigravity models for hya, through the agy CLI.
//!
//! A `Service` serves an OpenAI Chat Completions endpoint on a loopback port. hya reaches it
//! as an `openai` provider; each model round runs `agy -p` with all agy tools denied, so tool
//! calls come back to hya and run under hya's permissions.

mod agy;
mod config;
mod server;
mod transcript;

use std::sync::{Arc, Mutex, PoisonError};

use hya_bundle_sdk::conversion::decode_body;
use hya_bundle_sdk::dispatch::bundle::service;
use hya_bundle_sdk::dispatch::host::catalog_reader;
use hya_bundle_sdk::wire::{self as w, bundle as b, handshake as hs, host as h};
use hya_bundle_sdk::{
    AttachmentData, BundleAuthor, CallContext, CallError, Packet, Router, ServiceTask,
};
use serde_json::Value;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
const SERVICE: u64 = 1;

type Reply<M> = Result<Packet<M, AttachmentData>, CallError>;

struct AgyBundle {
    worker: Mutex<Option<ServiceTask>>,
    /// What the service is doing, for `Health`.
    status: Arc<Mutex<Result<String, String>>>,
}

impl BundleAuthor for AgyBundle {
    fn new() -> Self {
        Self {
            worker: Mutex::default(),
            status: Arc::new(Mutex::new(Ok("starting".into()))),
        }
    }

    fn describe(&self) -> hs::DescribeResponse {
        hs::DescribeResponse {
            concurrency: hs::Concurrency::Concurrent as i32,
            requires: vec![hs::InterfaceRequirement {
                interface: "hya.native.v3.host.CatalogReader".into(),
                min_revision: 1,
                min_host_release: None,
            }],
            exports: vec![hs::Export {
                interface: "hya.native.v3.bundle.Service".into(),
                interface_id: service::ID,
                revision: service::REVISION,
                handle: SERVICE,
                name: "agy".into(),
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    fn route(router: &mut Router<Self>) {
        hya_bundle_sdk::register_interface!(router, service);
    }
}

impl service::Handler<CallContext<'_>, AttachmentData> for AgyBundle {
    async fn start(
        &self,
        ctx: &CallContext<'_>,
        _: Packet<b::ExportRef, AttachmentData>,
    ) -> Reply<w::Empty> {
        let status = Arc::clone(&self.status);
        let task = ctx.spawn_service(move |ctx| {
            Box::pin(async move {
                if let Err(e) = run(ctx, &status).await {
                    *lock(&status) = Err(e);
                }
                Ok(())
            })
        })?;
        *lock(&self.worker) = Some(task);
        Ok(Packet::default())
    }

    async fn stop(
        &self,
        _: &CallContext<'_>,
        _: Packet<b::StopRequest, AttachmentData>,
    ) -> Reply<w::Empty> {
        let task = lock(&self.worker).take();
        if let Some(task) = task {
            task.stop().await?;
        }
        Ok(Packet::default())
    }

    async fn health(
        &self,
        _: &CallContext<'_>,
        _: Packet<b::ExportRef, AttachmentData>,
    ) -> Reply<b::HealthResponse> {
        let running = lock(&self.worker)
            .as_ref()
            .is_some_and(|t| !t.is_finished());
        let (healthy, status) = match (running, lock(&self.status).clone()) {
            (true, Ok(s)) => (true, s),
            (_, Err(e)) => (false, e),
            (false, Ok(_)) => (false, "stopped".into()),
        };
        Ok(Packet::new(b::HealthResponse {
            healthy,
            status,
            details: None,
        }))
    }
}

/// Read the config, bind the port and serve until the host stops the service.
async fn run(ctx: &CallContext<'_>, status: &Mutex<Result<String, String>>) -> Result<(), String> {
    let config = config::Config::parse(bundle_config(ctx).await?)?;
    let listener = tokio::net::TcpListener::bind(config.listen)
        .await
        .map_err(|e| format!("cannot listen on {}: {e}", config.listen))?;
    let bridge = Arc::new(server::Bridge {
        agy: agy::Agy {
            program: config.agy,
            workdir: agy::workdir()?,
        },
        api_key: config.api_key,
        threads: Mutex::default(),
    });
    *lock(status) = Ok(format!("serving http://{}/v1", config.listen));
    server::serve(listener, bridge, ctx.cancellation().cancelled()).await;
    Ok(())
}

async fn bundle_config(ctx: &CallContext<'_>) -> Result<Value, String> {
    let request = Packet::new(h::BundleConfigRequest {
        bundle: String::new(),
        field_mask: None,
    });
    let reply = ctx
        .host()
        .call(catalog_reader::BUNDLE_CONFIG, request)
        .await
        .map_err(|e| e.message)?;
    let value: Option<Value> = decode_body(&reply, &reply.message.config).map_err(|e| e.message)?;
    Ok(value.unwrap_or(Value::Null))
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

hya_bundle_sdk::export_native_bundle_v3!(AgyBundle, id = "anyin233/agy", version = VERSION);
