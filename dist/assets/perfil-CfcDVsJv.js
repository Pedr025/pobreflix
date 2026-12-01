import"./modulepreload-polyfill-B5Qt9EMX.js";import{s as P,i as X,g as V,r as ee}from"./supabaseClient-v8NJzY7G.js";import{e as te,f as oe,m as q}from"./authGuard-Cu5zjCdK.js";import{A as L,f as re}from"./avatarsData-C4dZQcCY.js";const j=new URLSearchParams(window.location.search),ie=/(?:#|&)(?:access_token|refresh_token|type=recovery|error_description)=/i.test(window.location.hash||"")||j.has("code")||j.get("type")==="recovery",ae=ie?null:te();let u=null,y=null,c={watched_history:[],watch_time_seconds:0,movies_count:0,level:1,favorite_category:""},A=0,N=0,F=!1;function U(e){const o=Math.max(0,Math.floor(Number(e)||0));if(o<60)return o>0?`${o}s`:"0min";const l=Math.floor(o/60),n=Math.floor(l/60),x=l%60;return n===0?`${x}min`:x>0?`${n}h ${x}min`:`${n}h`}function G(e){if(!e)return"";try{const o=Date.now()-Number(e);return o<3600*1e3?"Agora há pouco":o<1440*60*1e3?"Hoje":o<2880*60*1e3?"Ontem":new Date(Number(e)).toLocaleDateString("pt-BR",{day:"2-digit",month:"2-digit",year:"numeric"})}catch{return""}}async function K(e){if(!e)return null;try{const o=await ee(),l=o==null?void 0:o.access_token;if(!l)return null;const n=await fetch(`/api/profile-activity/${encodeURIComponent(e)}`,{headers:{Authorization:"Bearer "+l}});return n.ok?await n.json():null}catch{return null}}function R(e,o){const l=new Set,n=[];for(const x of[...Array.isArray(e)?e:[],...Array.isArray(o)?o:[]]){if(!x||!x.id)continue;const m=String(x.id);l.has(m)||(l.add(m),n.push(x))}return n.slice(0,40)}function i(e){return String(e||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#039;")}function z(e){const o=String(e||"").trim();return/^https?:\/\//i.test(o)?o:""}async function ne(){if(!u){A=0,N=0,c={watched_history:[],watch_time_seconds:0,movies_count:0,level:1,favorite_category:""},M();return}try{const[{count:e},{data:o},l]=await Promise.all([P.from("friendships").select("friend_id",{count:"exact",head:!0}).eq("user_id",u.id),P.rpc("get_pending_friend_requests"),K(u.id)]);A=e||0,N=Array.isArray(o)?o.length:0,l&&(c=l)}catch{}M()}function M(){var d,v;const e=document.getElementById("perfilHeroStatusBadge"),o=document.getElementById("cardAccountTitle"),l=document.getElementById("cardAccountDesc"),n=document.getElementById("cardAccountPill"),x=document.getElementById("cardVipPill"),m=document.getElementById("cardDuoPill"),t=document.getElementById("cardStatsPill"),r=document.getElementById("cardFriendsPill"),a=document.getElementById("cardHistoryPill");let s=[];try{s=JSON.parse(localStorage.getItem("continueWatching")||"[]")}catch{}const p=R(c==null?void 0:c.watched_history,s);if(a&&(a.innerHTML=p.length>0?`<i class="fas fa-play" aria-hidden="true"></i> ${p.length} título(s) assistido(s)`:'<i class="fas fa-play" aria-hidden="true"></i> Nenhum filme assistido ainda'),u){const g=y||{},$=((d=u.user_metadata)==null?void 0:d.display_name)||((v=u.user_metadata)==null?void 0:v.full_name)||(u.email?u.email.split("@")[0]:"Membro PK"),f=g.display_name||$,_=!!g.vip,b=!!g.vip_duo,E=Math.max(Number(g.movies_count)||0,Number(c==null?void 0:c.movies_count)||0,p.length),C=Math.max(Number(g.level)||1,Number(c==null?void 0:c.level)||1),h=U((c==null?void 0:c.watch_time_seconds)||0);e&&(e.innerHTML=_?`<i class="fas fa-crown text-amber-400"></i> ${i(f)} • VIP`:`<i class="fas fa-check-circle text-emerald-400"></i> ${i(f)}`),o&&(o.textContent=f||"Meu Perfil"),l&&(l.textContent=g.bio||"Edite seu nome, biografia, avatar, borda animada e capa personalizada."),n&&(n.innerHTML='<i class="fas fa-pen" aria-hidden="true"></i> Editar Perfil / Sair'),x&&(x.innerHTML=_?`<i class="fas fa-crown text-amber-400"></i> ${b?"VIP Duo Ativo":"VIP Ativo"} • ${g.tickets||0} ticket(s)`:`<i class="fas fa-crown text-amber-400"></i> Plano Gratuito • ${g.tickets||0} ticket(s)`),m&&(m.innerHTML=g.partner_name?`<i class="fas fa-heart text-pink-400"></i> Conectado com ${i(g.partner_name)}`:`<i class="fas fa-link"></i> ${b?"Pronto para vincular":"Ver VIP Duo"}`),t&&(t.innerHTML=`<i class="fas fa-trophy text-amber-400"></i> Nível ${C} • ${E} filmes • ${h}`),r&&(r.innerHTML=N>0?`<i class="fas fa-user-plus text-emerald-400"></i> ${A} amigos (${N} pendente)`:`<i class="fas fa-users"></i> ${A} amigo(s)`)}else e&&(e.innerHTML='<i class="fas fa-sign-in-alt"></i> Entrar ou Criar Conta'),o&&(o.textContent="Entrar ou Criar Conta"),l&&(l.textContent="Faça login com e-mail e senha para personalizar seu perfil, amigos e salas."),n&&(n.innerHTML='<i class="fas fa-sign-in-alt"></i> Fazer Login / Cadastrar'),x&&(x.innerHTML='<i class="fas fa-crown text-amber-400"></i> Ver Benefícios VIP'),m&&(m.innerHTML='<i class="fas fa-heart"></i> Conhecer VIP Duo'),t&&(t.innerHTML='<i class="fas fa-chart-line"></i> Ver Estatísticas'),r&&(r.innerHTML='<i class="fas fa-users"></i> Abrir Amigos')}P.auth.onAuthStateChange(e=>{e==="PASSWORD_RECOVERY"&&(F=!0,openProfileModal("recovery"))});const W=new URLSearchParams(window.location.search),D=W.get("uid")||W.get("id");async function se(e){const o=document.getElementById("publicUserProfileSection"),l=document.getElementById("publicUserProfileCard"),n=document.querySelector(".nf-profile-hero-stage"),x=document.querySelector(".profile-options-section");if(!(!o||!l)){n&&(n.style.display="none"),x&&(x.style.display="none"),o.style.display="block";try{const[{data:m,error:t},r]=await Promise.all([P.rpc("get_public_profiles",{p_ids:[e],p_limit:1,p_offset:0}),K(e)]),a=Array.isArray(m)&&m.length>0?m[0]:null;if(t||!a){l.innerHTML='<div style="padding:48px 20px; text-align:center; color:#fca5a5;">Perfil não encontrado.</div>';return}let s=!1,p=!1;if(u&&u.id!==e){const[{data:w},{data:T}]=await Promise.all([P.from("friendships").select("friend_id").eq("user_id",u.id).eq("friend_id",e).maybeSingle(),P.from("friend_requests").select("status").eq("sender_id",u.id).eq("recipient_id",e).eq("status","pending").maybeSingle()]);s=!!w,p=!!T}const d=a.display_name||"Membro PK",v=z(a.photo_url)||V(d),g=z(a.border_url),$=z(a.background_url),f=!!(a.bio&&String(a.bio).trim()),_=f?String(a.bio).trim():`${d} ainda não adicionou uma biografia.`,b=Array.isArray(r==null?void 0:r.watched_history)?r.watched_history:[],E=Math.max(Number(a.movies_count)||0,Number(r==null?void 0:r.movies_count)||0,b.length),C=Math.max(Number(a.level)||1,Number(r==null?void 0:r.level)||1),h=Number(r==null?void 0:r.watch_time_seconds)||0,S=U(h),k=r!=null&&r.favorite_category?String(r.favorite_category):"",I=Array.isArray(r==null?void 0:r.public_rooms)?r.public_rooms:[],J=b.length>0?`<div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(128px, 1fr)); gap:12px;">
                        ${b.slice(0,12).map(w=>{const T=String(w.id||""),Z=T.startsWith("canal_")?`player.html?canal=${encodeURIComponent(T.replace("canal_",""))}`:`detalhes.html?id=${encodeURIComponent(T)}`,O=z(w.capa),Q=G(w.watchedAt);return`
                                <a href="${Z}" style="display:flex; flex-direction:column; border-radius:12px; overflow:hidden; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.09); text-decoration:none; color:#fff; transition:transform 0.18s ease;">
                                    <div style="position:relative; aspect-ratio:2/3; background:#18181f; overflow:hidden;">
                                        ${O?`<img src="${i(O)}" alt="${i(w.nome||"")}" loading="lazy" style="width:100%; height:100%; object-fit:cover;">`:'<div style="width:100%; height:100%; display:flex; align-items:center; justify-content:center; color:#52525b;"><i class="fas fa-film" style="font-size:28px;"></i></div>'}
                                        <span style="position:absolute; top:6px; left:6px; padding:2px 7px; border-radius:6px; background:rgba(0,0,0,0.75); color:#e4e4e7; font-size:10px; font-weight:700;">${w.isSerie?"Série":"Filme"}</span>
                                    </div>
                                    <div style="padding:8px 9px;">
                                        <div style="font-size:12px; font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${i(w.nome||"Título")}</div>
                                        <div style="font-size:10.5px; color:#9ca3af; margin-top:2px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${i(Q||w.categoria||"Assistido")}</div>
                                    </div>
                                </a>
                            `}).join("")}
                    </div>`:`<div style="padding:22px 16px; border-radius:14px; background:rgba(255,255,255,0.03); border:1px dashed rgba(255,255,255,0.12); text-align:center; color:#9ca3af; font-size:13.5px;">
                        <i class="fas fa-film" style="font-size:22px; color:#52525b; display:block; margin-bottom:8px;"></i>
                        ${E>0?`${i(d)} já assistiu a ${E} título(s), mas o histórico detalhado ainda não foi registrado.`:`${i(d)} ainda não assistiu a filmes.`}
                    </div>`,Y=I.length>0?`<div style="display:flex; flex-direction:column; gap:8px;">
                        ${I.map(w=>`
                            <a href="pkparty.html?room=${encodeURIComponent(w.code)}" style="display:flex; align-items:center; justify-content:space-between; gap:12px; padding:12px 14px; border-radius:12px; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.09); text-decoration:none; color:#fff;">
                                <div style="min-width:0;">
                                    <div style="font-size:13.5px; font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${i(w.name||"Sala PK Party")}</div>
                                    <div style="font-size:11.5px; color:#9ca3af;">Código: ${i(w.code)}</div>
                                </div>
                                <span style="padding:6px 12px; border-radius:9999px; background:#e50914; color:#fff; font-size:11.5px; font-weight:700;">Entrar</span>
                            </a>
                        `).join("")}
                    </div>`:`<div style="padding:18px 16px; border-radius:14px; background:rgba(255,255,255,0.03); border:1px dashed rgba(255,255,255,0.12); text-align:center; color:#9ca3af; font-size:13px;">
                        ${i(d)} ainda não criou salas públicas no PK Party.
                    </div>`;l.innerHTML=`
                    <div style="height:175px; position:relative; background:${$?`url('${i($)}') center/cover no-repeat`:"linear-gradient(135deg, rgba(229,9,20,0.35), #14141c)"};">
                        <div style="position:absolute; inset:0; background:linear-gradient(to top, #111116 0%, rgba(17,17,22,0.2) 100%);"></div>
                        <button type="button" onclick="window.history.length > 1 ? history.back() : (window.location.href='index.html')" style="position:absolute; top:16px; left:16px; padding:7px 13px; border-radius:9999px; background:rgba(0,0,0,0.55); border:1px solid rgba(255,255,255,0.2); color:#fff; font-size:12px; font-weight:700; cursor:pointer; backdrop-filter:blur(8px);">
                            <i class="fas fa-arrow-left"></i> Voltar
                        </button>
                        ${a.vip?`<span style="position:absolute; top:16px; right:16px; padding:6px 12px; border-radius:9999px; background:rgba(245,158,11,0.2); border:1px solid rgba(245,158,11,0.5); color:#fbbf24; font-size:12px; font-weight:800;"><i class="fas fa-crown"></i> ${a.vip_duo?"VIP Duo":"VIP"}</span>`:""}
                    </div>
                    <div style="padding:0 24px 28px; margin-top:-52px; position:relative; z-index:2;">
                        <div style="text-align:center;">
                            <div style="position:relative; width:104px; height:104px; margin:0 auto 14px;">
                                <img src="${i(v)}" alt="${i(d)}" referrerpolicy="no-referrer" style="width:100%; height:100%; border-radius:50%; object-fit:cover; border:3px solid #111116; background:#1c1c24;" onerror="this.src='${i(V(d))}'">
                                ${g?`<img src="${i(g)}" alt="" style="position:absolute; inset:-18%; width:136%; height:136%; object-fit:contain; pointer-events:none;">`:""}
                            </div>
                            <h1 style="font-size:24px; font-weight:800; color:#fff; margin-bottom:6px;">${i(d)}</h1>
                            <p style="font-size:14px; color:${f?"#d4d4d8":"#71717a"}; font-style:${f?"normal":"italic"}; max-width:540px; margin:0 auto 20px;">${f?`"${i(_)}"`:i(_)}</p>

                            <div style="display:flex; justify-content:center; gap:12px; flex-wrap:wrap; max-width:440px; margin:0 auto 24px;">
                                <button type="button" id="pubProfileFriendBtn" style="flex:1; min-width:200px; padding:12px 18px; border-radius:12px; font-weight:800; font-size:14px; cursor:${s||p?"default":"pointer"}; border:${s?"1px solid rgba(16,185,129,0.4)":"none"}; background:${s?"rgba(16,185,129,0.16)":p?"#27272a":"#0063e5"}; color:${s?"#6ee7b7":"#fff"};" ${s||p?"disabled":""}>
                                    ${s?'<i class="fas fa-heart"></i> Vocês são Amigos':p?'<i class="fas fa-clock"></i> Pedido Enviado':'<i class="fas fa-user-plus"></i> Enviar Pedido de Amizade'}
                                </button>
                                <a href="amigos.html" style="padding:12px 18px; border-radius:12px; background:rgba(255,255,255,0.08); border:1px solid rgba(255,255,255,0.14); color:#fff; font-weight:700; font-size:14px; text-decoration:none; display:inline-flex; align-items:center; gap:8px;">
                                    <i class="fas fa-users"></i> Comunidade
                                </a>
                            </div>
                        </div>

                        <!-- Estatísticas do Usuário -->
                        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(145px, 1fr)); gap:10px; margin-bottom:26px;">
                            <div style="padding:12px 14px; border-radius:12px; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.09); text-align:center;">
                                <div style="font-size:11px; color:#a3a3a3; font-weight:700;">NÍVEL</div>
                                <div style="font-size:18px; font-weight:900; color:#fff; margin-top:2px;">LVL ${C}</div>
                            </div>
                            <div style="padding:12px 14px; border-radius:12px; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.09); text-align:center;">
                                <div style="font-size:11px; color:#a3a3a3; font-weight:700;">FILMES ASSISTIDOS</div>
                                <div style="font-size:18px; font-weight:900; color:#fff; margin-top:2px;">${E}</div>
                            </div>
                            <div style="padding:12px 14px; border-radius:12px; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.09); text-align:center;">
                                <div style="font-size:11px; color:#a3a3a3; font-weight:700;">TEMPO ASSISTIDO</div>
                                <div style="font-size:18px; font-weight:900; color:#fff; margin-top:2px;">${i(S)}</div>
                            </div>
                            <div style="padding:12px 14px; border-radius:12px; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.09); text-align:center;">
                                <div style="font-size:11px; color:#a3a3a3; font-weight:700;">GÊNERO FAVORITO</div>
                                <div style="font-size:15px; font-weight:800; color:${k?"#fff":"#71717a"}; margin-top:4px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${i(k||"Nenhum ainda")}</div>
                            </div>
                            <div style="padding:12px 14px; border-radius:12px; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.09); text-align:center;">
                                <div style="font-size:11px; color:#a3a3a3; font-weight:700;">AMIZADE</div>
                                <div style="font-size:16px; font-weight:800; color:${s?"#34d399":"#60a5fa"}; margin-top:4px;">${s?"Amigo":"Comunidade"}</div>
                            </div>
                        </div>

                        <!-- Filmes e Séries Assistidos -->
                        <div style="margin-bottom:24px;">
                            <h2 style="font-size:15px; font-weight:800; color:#fff; margin-bottom:12px; display:flex; align-items:center; gap:8px;">
                                <i class="fas fa-film" style="color:#e50914;"></i> Filmes e Séries Assistidos
                            </h2>
                            ${J}
                        </div>

                        <!-- Salas Públicas no PK Party -->
                        <div>
                            <h2 style="font-size:15px; font-weight:800; color:#fff; margin-bottom:12px; display:flex; align-items:center; gap:8px;">
                                <i class="fas fa-users" style="color:#60a5fa;"></i> Salas no PK Party
                            </h2>
                            ${Y}
                        </div>
                    </div>
                `;const B=document.getElementById("pubProfileFriendBtn");B&&!s&&!p&&(B.onclick=async()=>{if(!u){showPerfilToast("Faça login para adicionar amigos.","fas fa-info-circle");return}B.disabled=!0,B.innerHTML='<i class="fas fa-spinner fa-spin"></i> Enviando...';const{error:w}=await P.from("friend_requests").upsert({sender_id:u.id,recipient_id:e,status:"pending"},{onConflict:"sender_id,recipient_id"});if(w){B.disabled=!1,B.innerHTML='<i class="fas fa-user-plus"></i> Enviar Pedido de Amizade',showPerfilToast("Não foi possível enviar o pedido.","fas fa-exclamation-triangle");return}B.style.background="#27272a",B.style.cursor="default",B.innerHTML='<i class="fas fa-clock"></i> Pedido Enviado',showPerfilToast("Pedido de amizade enviado!")})}catch(m){console.error("Erro ao carregar perfil público:",m),l.innerHTML='<div style="padding:48px 20px; text-align:center; color:#fca5a5;">Erro ao carregar perfil.</div>'}}}X({waitForAuth:ae,onUserLoaded:async(e,o)=>{u=e,y=o,D&&(!e||D!==e.id)?await se(D):await ne()}});window.closeProfileModal=function(){const e=document.getElementById("perfilModalOverlay");e&&(e.style.display="none")};window.openProfileModal=function(e){var x,m;const o=document.getElementById("perfilModalOverlay"),l=document.getElementById("perfilModalTitle"),n=document.getElementById("perfilModalBody");if(!(!o||!l||!n)){if(e==="recovery"||F){l.textContent="Redefinir Senha",n.innerHTML=`
                    <form id="perfilRecoveryForm" style="display:flex; flex-direction:column; gap:12px;">
                        <p style="font-size:13px; color:#b3b3b3;">Digite sua nova senha abaixo para concluir a recuperação da sua conta.</p>
                        <input id="recNewPassword" type="password" minlength="6" required placeholder="Nova senha (mínimo 6 caracteres)" style="width:100%; padding:11px 14px; border-radius:10px; background:#1c1c24; border:1px solid rgba(255,255,255,0.14); color:#fff;">
                        <input id="recConfirmPassword" type="password" minlength="6" required placeholder="Confirmar nova senha" style="width:100%; padding:11px 14px; border-radius:10px; background:#1c1c24; border:1px solid rgba(255,255,255,0.14); color:#fff;">
                        <div id="recErrorBox" style="display:none; color:#f87171; font-size:12px; font-weight:600;"></div>
                        <button type="submit" style="padding:12px; border-radius:10px; background:#e50914; border:none; color:#fff; font-weight:800; cursor:pointer;">Salvar Nova Senha</button>
                    </form>
                `,document.getElementById("perfilRecoveryForm").onsubmit=async t=>{t.preventDefault();const r=document.getElementById("recNewPassword").value,a=document.getElementById("recConfirmPassword").value,s=document.getElementById("recErrorBox");if(r!==a){s.textContent="As senhas não coincidem.",s.style.display="block";return}const{error:p}=await P.auth.updateUser({password:r});if(p){s.textContent=p.message,s.style.display="block";return}F=!1,closeProfileModal(),showPerfilToast("Senha redefinida com sucesso!")},o.style.display="flex";return}if(e==="account")if(!u)l.textContent="Entrar ou Criar Conta PK",H(n,"login");else{l.textContent="Personalizar Meu Perfil";const t=y||{},r=t.display_name||((x=u.user_metadata)==null?void 0:x.display_name)||((m=u.email)==null?void 0:m.split("@")[0])||"Usuário PK",a=z(t.photo_url)||V(r);n.innerHTML=`
                        <form id="perfilEditForm" style="display:flex; flex-direction:column; gap:14px;">
                            <div style="display:flex; align-items:center; gap:14px; background:rgba(255,255,255,0.04); padding:12px; border-radius:14px; border:1px solid rgba(255,255,255,0.08);">
                                <img id="editAvatarPreview" src="${i(a)}" style="width:58px; height:58px; border-radius:50%; object-fit:cover; background:#222;">
                                <div style="min-width:0; flex:1;">
                                    <div style="font-size:15px; font-weight:800;">${i(r)}</div>
                                    <div style="font-size:12px; color:#a3a3a3; overflow:hidden; text-overflow:ellipsis;">${i(u.email||"")}</div>
                                </div>
                                <button type="button" id="perfilLogoutBtn" style="padding:8px 12px; border-radius:10px; background:rgba(239,68,68,0.15); border:1px solid rgba(239,68,68,0.4); color:#fca5a5; font-size:12px; font-weight:700; cursor:pointer;">Sair</button>
                            </div>
                            <div>
                                <label style="font-size:11px; color:#a3a3a3; font-weight:700; display:block; margin-bottom:5px;">Nome de exibição</label>
                                <input id="editDisplayName" type="text" maxlength="80" required value="${i(r)}" style="width:100%; padding:10px 12px; border-radius:10px; background:#1c1c24; border:1px solid rgba(255,255,255,0.14); color:#fff;">
                            </div>
                            <div>
                                <label style="font-size:11px; color:#a3a3a3; font-weight:700; display:block; margin-bottom:5px;">Biografia</label>
                                <textarea id="editBio" rows="2" maxlength="300" style="width:100%; padding:10px 12px; border-radius:10px; background:#1c1c24; border:1px solid rgba(255,255,255,0.14); color:#fff; resize:vertical;">${i(t.bio||"")}</textarea>
                            </div>
                            <div>
                                <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:5px;">
                                    <label style="font-size:11px; color:#a3a3a3; font-weight:700;">URL da Foto / Avatar (https://)</label>
                                    <button type="button" id="toggleAvatarGalleryBtn" style="padding:4px 10px; border-radius:9999px; background:rgba(229,9,20,0.16); border:1px solid rgba(229,9,20,0.45); color:#fca5a5; font-size:11px; font-weight:700; cursor:pointer;">
                                        <i class="fas fa-images"></i> Escolher da Galeria
                                    </button>
                                </div>
                                <input id="editPhotoUrl" type="url" maxlength="500" value="${i(t.photo_url||"")}" placeholder="https://..." style="width:100%; padding:10px 12px; border-radius:10px; background:#1c1c24; border:1px solid rgba(255,255,255,0.14); color:#fff;">
                                <div id="perfilAvatarGalleryWrap" style="display:none; margin-top:10px; padding:10px; border-radius:12px; background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.1);">
                                    <div id="perfilAvatarCatTabs" style="display:flex; gap:6px; overflow-x:auto; padding-bottom:8px; margin-bottom:8px; scrollbar-width:thin;"></div>
                                    <div id="perfilAvatarGrid" style="display:grid; grid-template-columns:repeat(auto-fill, minmax(56px, 1fr)); gap:8px; max-height:210px; overflow-y:auto; padding-right:2px;"></div>
                                </div>
                            </div>
                            <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
                                <div>
                                    <label style="font-size:11px; color:#a3a3a3; font-weight:700; display:block; margin-bottom:5px;">URL da Borda</label>
                                    <input id="editBorderUrl" type="url" maxlength="500" value="${i(t.border_url||"")}" placeholder="https://..." style="width:100%; padding:10px 12px; border-radius:10px; background:#1c1c24; border:1px solid rgba(255,255,255,0.14); color:#fff;">
                                </div>
                                <div>
                                    <label style="font-size:11px; color:#a3a3a3; font-weight:700; display:block; margin-bottom:5px;">URL da Capa (Banner)</label>
                                    <input id="editBgUrl" type="url" maxlength="500" value="${i(t.background_url||"")}" placeholder="https://..." style="width:100%; padding:10px 12px; border-radius:10px; background:#1c1c24; border:1px solid rgba(255,255,255,0.14); color:#fff;">
                                </div>
                            </div>
                            <div id="perfilEditMsg" style="display:none; font-size:12px; font-weight:700;"></div>
                            <button type="submit" style="padding:12px; border-radius:10px; background:#e50914; border:none; color:#fff; font-weight:800; cursor:pointer;">Salvar Alterações</button>
                        </form>
                    `;const s=document.getElementById("toggleAvatarGalleryBtn"),p=document.getElementById("perfilAvatarGalleryWrap"),d=document.getElementById("perfilAvatarCatTabs"),v=document.getElementById("perfilAvatarGrid"),g=document.getElementById("editPhotoUrl"),$=document.getElementById("editAvatarPreview");if(g&&$&&g.addEventListener("input",()=>{const f=z(g.value);f&&($.src=f)}),s&&p&&d&&v){let f=Math.max(0,L.findIndex(b=>b.id==="harry-potter"));const _=b=>{f=b;const E=L[b]||L[0];d.innerHTML=L.map((h,S)=>`
                                <button type="button" data-sec-idx="${S}" style="flex-shrink:0; padding:5px 10px; border-radius:9999px; font-size:11px; font-weight:700; cursor:pointer; border:1px solid ${S===b?"#e50914":"rgba(255,255,255,0.14)"}; background:${S===b?"#e50914":"rgba(255,255,255,0.06)"}; color:#fff;">
                                    ${i(h.title)}
                                </button>
                            `).join(""),d.querySelectorAll("button").forEach(h=>{h.onclick=()=>_(Number(h.dataset.secIdx))});const C=((g==null?void 0:g.value)||"").trim();v.innerHTML="",((E==null?void 0:E.urls)||[]).forEach(h=>{const S=re(h),k=document.createElement("button");k.type="button",k.title=S,k.style.cssText=`padding:2px; border-radius:9999px; cursor:pointer; background:#1c1c24; border:2px solid ${C===h?"#e50914":"transparent"}; aspect-ratio:1/1; overflow:hidden;`;const I=document.createElement("img");I.src=h,I.alt=S,I.loading="lazy",I.referrerPolicy="no-referrer",I.style.cssText="width:100%; height:100%; object-fit:cover; border-radius:9999px; display:block;",I.onerror=()=>k.remove(),k.appendChild(I),k.onclick=()=>{g&&(g.value=h),$&&($.src=h),_(f)},v.appendChild(k)})};s.onclick=()=>{const b=p.style.display==="none";p.style.display=b?"block":"none",b&&_(f)}}document.getElementById("perfilLogoutBtn").onclick=async()=>{closeProfileModal(),showPerfilToast("Você saiu da sua conta."),await oe()},document.getElementById("perfilEditForm").onsubmit=async f=>{f.preventDefault();const _=document.getElementById("perfilEditMsg"),b=document.getElementById("editDisplayName").value.trim(),E=document.getElementById("editBio").value.trim(),C=document.getElementById("editPhotoUrl").value.trim(),h=document.getElementById("editBorderUrl").value.trim(),S=document.getElementById("editBgUrl").value.trim(),{data:k,error:I}=await P.from("profiles").update({display_name:b||"Usuário PK",bio:E,photo_url:C,border_url:h,background_url:S}).eq("id",u.id).select().single();if(I){_.style.color="#f87171",_.textContent="Erro ao salvar perfil: "+I.message,_.style.display="block";return}y=k,localStorage.setItem("currentUserProfile",JSON.stringify({uid:u.id,id:u.id,displayName:k.display_name,photoURL:k.photo_url,email:u.email})),M(),closeProfileModal(),showPerfilToast("Perfil atualizado com sucesso!"),window.location.reload()}}else if(e==="history"){l.textContent="Filmes & Séries Assistidos";let t=[];try{t=JSON.parse(localStorage.getItem("continueWatching")||"[]")}catch{}const r=R(c==null?void 0:c.watched_history,t);r.length===0?n.innerHTML='<div style="text-align:center; padding:24px 0; color:#a3a3a3; font-size:13.5px;">Você ainda não assistiu a filmes. Comece a assistir pelo <a href="catalogo.html" style="color:#fff; font-weight:700;">Catálogo</a>!</div>':(n.innerHTML=`
                        <div style="display:flex; flex-direction:column; gap:10px;">
                            ${r.slice(0,20).map(a=>{const s=String(a.id||""),p=s.startsWith("canal_")?`player.html?canal=${encodeURIComponent(s.replace("canal_",""))}`:`detalhes.html?id=${encodeURIComponent(s)}`,d=G(a.watchedAt);return`
                                    <a href="${p}" style="display:flex; align-items:center; gap:12px; padding:10px; border-radius:12px; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.08); text-decoration:none; color:#fff;">
                                        <img src="${i(a.capa||"")}" style="width:52px; height:72px; border-radius:8px; object-fit:cover; background:#222;" onerror="this.style.display='none'">
                                        <div style="min-width:0; flex:1;">
                                            <div style="font-size:14px; font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${i(a.nome||"Título")}</div>
                                            <div style="font-size:12px; color:#a3a3a3;">${i(a.categoria||(a.isSerie?"Série":"Filme"))}${d?" • "+i(d):""}</div>
                                        </div>
                                        <i class="fas fa-play" style="color:#e50914;"></i>
                                    </a>
                                `}).join("")}
                            <button type="button" id="clearHistoryBtn" style="margin-top:8px; padding:10px; border-radius:10px; background:rgba(239,68,68,0.14); border:1px solid rgba(239,68,68,0.35); color:#fca5a5; font-weight:700; cursor:pointer;">Limpar Histórico Local</button>
                        </div>
                    `,document.getElementById("clearHistoryBtn").onclick=()=>{localStorage.removeItem("continueWatching"),M(),closeProfileModal(),showPerfilToast("Histórico local limpo.")})}else if(e==="vip"){l.textContent="Assinatura VIP & Ingressos";const t=y||{};n.innerHTML=`
                    <div style="display:flex; flex-direction:column; gap:14px;">
                        <div style="padding:16px; border-radius:14px; background:linear-gradient(135deg, rgba(245,158,11,0.16), rgba(229,9,20,0.08)); border:1px solid rgba(245,158,11,0.35);">
                            <div style="font-size:15px; font-weight:800; color:#fbbf24; margin-bottom:4px;">
                                <i class="fas fa-crown"></i> ${t.vip?t.vip_duo?"Plano VIP Duo Ativo":"Plano VIP Ativo":"Conta Gratuita"}
                            </div>
                            <p style="font-size:12.5px; color:#d4d4d8; margin:0;">
                                Ingressos (Tickets) para salas PK Party: <strong>${t.tickets||0}</strong>
                            </p>
                        </div>
                        <a href="vip.html" style="display:block; text-align:center; padding:12px; border-radius:10px; background:#f59e0b; color:#111; font-weight:900; text-decoration:none;">Ver Planos VIP e Benefícios</a>
                        <a href="pkparty.html" style="display:block; text-align:center; padding:12px; border-radius:10px; background:rgba(255,255,255,0.08); color:#fff; font-weight:700; text-decoration:none;">Ir para o PK Party</a>
                    </div>
                `}else if(e==="duo")l.textContent="Vincular Conta (VIP Duo)",u?y!=null&&y.vip_duo?y.partner_uid?(n.innerHTML=`
                        <div style="display:flex; flex-direction:column; gap:14px;">
                            <div style="padding:14px; border-radius:14px; background:rgba(236,72,153,0.12); border:1px solid rgba(236,72,153,0.35);">
                                <div style="font-size:14px; font-weight:800; color:#f9a8d4;"><i class="fas fa-heart"></i> Parceiro(a) vinculado(a)</div>
                                <div style="font-size:16px; font-weight:900; margin-top:4px;">${i(y.partner_name||"Parceiro VIP Duo")}</div>
                            </div>
                            <button type="button" id="unlinkDuoBtn" style="padding:11px; border-radius:10px; background:rgba(239,68,68,0.18); border:1px solid rgba(239,68,68,0.4); color:#fca5a5; font-weight:700; cursor:pointer;">Desvincular Parceiro Duo</button>
                        </div>
                    `,document.getElementById("unlinkDuoBtn").onclick=async()=>{if(!confirm("Deseja desvincular sua conta Duo?"))return;const{error:t}=await P.rpc("unlink_vip_duo_partner");if(t){showPerfilToast(t.message,"fas fa-exclamation-triangle");return}y.partner_uid=null,y.partner_name=null,y.shared_pet_id=null,M(),closeProfileModal(),showPerfilToast("Vínculo VIP Duo encerrado.")}):(n.innerHTML=`
                        <form id="linkDuoForm" style="display:flex; flex-direction:column; gap:12px;">
                            <p style="font-size:13px; color:#b3b3b3;">Informe o e-mail da outra conta que também possui <strong>VIP Duo</strong> ativo:</p>
                            <input id="duoPartnerEmail" type="email" required placeholder="email-do-parceiro@exemplo.com" style="width:100%; padding:11px 14px; border-radius:10px; background:#1c1c24; border:1px solid rgba(255,255,255,0.14); color:#fff;">
                            <div id="duoErrMsg" style="display:none; font-size:12px; color:#f87171;"></div>
                            <button type="submit" style="padding:12px; border-radius:10px; background:#ec4899; border:none; color:#fff; font-weight:800; cursor:pointer;">Vincular Contas Duo</button>
                        </form>
                    `,document.getElementById("linkDuoForm").onsubmit=async t=>{t.preventDefault();const r=document.getElementById("duoPartnerEmail").value.trim(),a=document.getElementById("duoErrMsg"),{data:s,error:p}=await P.rpc("link_vip_duo_partner",{p_partner_email:r});if(p){a.textContent=p.message,a.style.display="block";return}y.partner_uid=s.partner_uid,y.partner_name=s.partner_name,y.shared_pet_id=s.shared_pet_id,M(),closeProfileModal(),showPerfilToast("Conta vinculada com "+(s.partner_name||"sucesso")+"!")}):n.innerHTML=`
                        <div style="display:flex; flex-direction:column; gap:12px;">
                            <p style="font-size:13px; color:#d4d4d8; line-height:1.5;">O recurso <strong>VIP Duo</strong> permite conectar duas contas para compartilhar o mascote Faísca e benefícios especiais.</p>
                            <a href="vip.html" style="display:block; text-align:center; padding:12px; border-radius:10px; background:#f59e0b; color:#111; font-weight:900; text-decoration:none;">Conhecer VIP Duo</a>
                        </div>
                    `:n.innerHTML=`<p style="font-size:13px; color:#b3b3b3;">Faça login primeiro para gerenciar seu vínculo VIP Duo.</p><button type="button" onclick="openProfileModal('account')" style="margin-top:10px; padding:10px 14px; border-radius:10px; background:#e50914; border:none; color:#fff; font-weight:700; cursor:pointer;">Entrar na Conta</button>`;else if(e==="stats"){l.textContent="Estatísticas & Cartaz";const t=y||{};let r=[],a=[];try{r=JSON.parse(localStorage.getItem("continueWatching")||"[]")}catch{}try{a=JSON.parse(localStorage.getItem("myWatchlist")||"[]")}catch{}const s=R(c==null?void 0:c.watched_history,r),p=Math.max(Number(t.movies_count)||0,Number(c==null?void 0:c.movies_count)||0,s.length),d=Math.max(Number(t.level)||1,Number(c==null?void 0:c.level)||1),v=U((c==null?void 0:c.watch_time_seconds)||0),g=(c==null?void 0:c.favorite_category)||"Nenhum ainda",$=s.length>0?`<div style="margin-top:12px; margin-bottom:14px;">
                        <div style="font-size:12px; font-weight:700; color:#a3a3a3; margin-bottom:8px;">ÚLTIMOS ASSISTIDOS</div>
                        <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(84px, 1fr)); gap:8px;">
                            ${s.slice(0,8).map(f=>`
                                <a href="${String(f.id||"").startsWith("canal_")?"player.html?canal="+encodeURIComponent(String(f.id).replace("canal_","")):"detalhes.html?id="+encodeURIComponent(f.id||"")}" style="text-decoration:none; color:#fff;">
                                    <img src="${i(f.capa||"")}" alt="${i(f.nome||"")}" style="width:100%; aspect-ratio:2/3; object-fit:cover; border-radius:8px; background:#1c1c24; border:1px solid rgba(255,255,255,0.1);" onerror="this.style.opacity='0.3'">
                                    <div style="font-size:10.5px; font-weight:600; margin-top:4px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${i(f.nome||"Título")}</div>
                                </a>
                            `).join("")}
                        </div>
                    </div>`:'<div style="margin-top:12px; margin-bottom:14px; padding:14px; border-radius:12px; background:rgba(255,255,255,0.03); border:1px dashed rgba(255,255,255,0.12); text-align:center; color:#9ca3af; font-size:12.5px;">Você ainda não assistiu a filmes.</div>';n.innerHTML=`
                    <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:10px;">
                        <div style="padding:14px; border-radius:12px; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.08); text-align:center;">
                            <div style="font-size:11px; color:#a3a3a3; font-weight:700;">NÍVEL</div>
                            <div style="font-size:22px; font-weight:900; color:#fff;">${d}</div>
                        </div>
                        <div style="padding:14px; border-radius:12px; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.08); text-align:center;">
                            <div style="font-size:11px; color:#a3a3a3; font-weight:700;">FILMES ASSISTIDOS</div>
                            <div style="font-size:22px; font-weight:900; color:#fff;">${p}</div>
                        </div>
                        <div style="padding:14px; border-radius:12px; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.08); text-align:center;">
                            <div style="font-size:11px; color:#a3a3a3; font-weight:700;">TEMPO ASSISTIDO</div>
                            <div style="font-size:20px; font-weight:900; color:#fff;">${i(v)}</div>
                        </div>
                        <div style="padding:14px; border-radius:12px; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.08); text-align:center;">
                            <div style="font-size:11px; color:#a3a3a3; font-weight:700;">GÊNERO FAVORITO</div>
                            <div style="font-size:15px; font-weight:800; color:#fff; margin-top:4px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${i(g)}</div>
                        </div>
                        <div style="padding:14px; border-radius:12px; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.08); text-align:center;">
                            <div style="font-size:11px; color:#a3a3a3; font-weight:700;">AMIGOS</div>
                            <div style="font-size:22px; font-weight:900; color:#fff;">${A}</div>
                        </div>
                        <div style="padding:14px; border-radius:12px; background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.08); text-align:center;">
                            <div style="font-size:11px; color:#a3a3a3; font-weight:700;">MINHA LISTA</div>
                            <div style="font-size:22px; font-weight:900; color:#fff;">${a.length}</div>
                        </div>
                    </div>
                    ${$}
                    <a href="pkparty.html" style="display:block; text-align:center; padding:12px; border-radius:10px; background:#e50914; color:#fff; font-weight:800; text-decoration:none;">Abrir Salas no PK Party</a>
                `}else if(e==="prefs"){l.textContent="Preferências & Cache";const t=localStorage.getItem("pk_pref_autoplay")!=="false",r=localStorage.getItem("pk_pref_skip_intro")==="true";n.innerHTML=`
                    <div style="display:flex; flex-direction:column; gap:12px;">
                        <label style="display:flex; align-items:center; justify-content:space-between; padding:12px; border-radius:12px; background:rgba(255,255,255,0.04); cursor:pointer;">
                            <span style="font-size:13px; font-weight:600;">Reproduzir próximo episódio automaticamente</span>
                            <input type="checkbox" id="prefAutoplayChk" ${t?"checked":""}>
                        </label>
                        <label style="display:flex; align-items:center; justify-content:space-between; padding:12px; border-radius:12px; background:rgba(255,255,255,0.04); cursor:pointer;">
                            <span style="font-size:13px; font-weight:600;">Pular abertura quando disponível</span>
                            <input type="checkbox" id="prefSkipIntroChk" ${r?"checked":""}>
                        </label>
                        <button type="button" id="clearCatalogCacheBtn" style="padding:11px; border-radius:10px; background:rgba(255,255,255,0.08); border:1px solid rgba(255,255,255,0.15); color:#fff; font-weight:700; cursor:pointer;">Limpar Cache do Catálogo</button>
                    </div>
                `,document.getElementById("prefAutoplayChk").onchange=a=>{localStorage.setItem("pk_pref_autoplay",String(a.target.checked)),showPerfilToast("Preferência salva!")},document.getElementById("prefSkipIntroChk").onchange=a=>{localStorage.setItem("pk_pref_skip_intro",String(a.target.checked)),showPerfilToast("Preferência salva!")},document.getElementById("clearCatalogCacheBtn").onclick=()=>{localStorage.removeItem("cached_filmes_db"),showPerfilToast("Cache do catálogo limpo!")}}else e==="support"&&(l.textContent="Suporte & Comunidade",n.innerHTML=`
                    <div style="display:flex; flex-direction:column; gap:10px;">
                        <a href="pkparty.html" style="padding:12px 14px; border-radius:12px; background:rgba(255,255,255,0.05); color:#fff; font-weight:700; text-decoration:none; display:flex; align-items:center; justify-content:space-between;"><span><i class="fas fa-users" style="margin-right:8px;"></i> Salas PK Party</span><i class="fas fa-chevron-right"></i></a>
                        <a href="amigos.html" style="padding:12px 14px; border-radius:12px; background:rgba(255,255,255,0.05); color:#fff; font-weight:700; text-decoration:none; display:flex; align-items:center; justify-content:space-between;"><span><i class="fas fa-user-friends" style="margin-right:8px;"></i> Comunidade e Amigos</span><i class="fas fa-chevron-right"></i></a>
                        <a href="vip.html" style="padding:12px 14px; border-radius:12px; background:rgba(255,255,255,0.05); color:#fff; font-weight:700; text-decoration:none; display:flex; align-items:center; justify-content:space-between;"><span><i class="fas fa-crown text-amber-400" style="margin-right:8px;"></i> Seja VIP PK FILMES</span><i class="fas fa-chevron-right"></i></a>
                        <a href="https://wa.me/5511968129944" target="_blank" rel="noopener noreferrer" style="padding:12px 14px; border-radius:12px; background:rgba(16,185,129,0.16); border:1px solid rgba(16,185,129,0.4); color:#6ee7b7; font-weight:800; text-decoration:none; display:flex; align-items:center; justify-content:space-between;"><span><i class="fab fa-whatsapp" style="margin-right:8px;"></i> Atendimento via WhatsApp</span><i class="fas fa-external-link-alt"></i></a>
                    </div>
                `);o.style.display="flex"}};function H(e,o="login"){e.innerHTML=`
                <div style="display:flex; gap:8px; margin-bottom:14px;">
                    <button type="button" id="tabLoginBtn" style="flex:1; padding:9px; border-radius:10px; border:none; font-weight:800; cursor:pointer; background:${o==="login"?"#e50914":"#222"}; color:#fff;">Entrar</button>
                    <button type="button" id="tabRegBtn" style="flex:1; padding:9px; border-radius:10px; border:none; font-weight:800; cursor:pointer; background:${o==="register"?"#e50914":"#222"}; color:#fff;">Criar Conta</button>
                    <button type="button" id="tabForgotBtn" style="flex:1; padding:9px; border-radius:10px; border:none; font-weight:800; cursor:pointer; background:${o==="forgot"?"#e50914":"#222"}; color:#fff;">Recuperar</button>
                </div>
                <form id="perfilAuthForm" style="display:flex; flex-direction:column; gap:11px;">
                    ${o==="register"?'<input id="authNameInput" type="text" required maxlength="80" placeholder="Seu nome de exibição" style="width:100%; padding:11px 13px; border-radius:10px; background:#1c1c24; border:1px solid rgba(255,255,255,0.14); color:#fff;">':""}
                    <input id="authEmailInput" type="email" required placeholder="Seu e-mail" style="width:100%; padding:11px 13px; border-radius:10px; background:#1c1c24; border:1px solid rgba(255,255,255,0.14); color:#fff;">
                    ${o!=="forgot"?'<input id="authPassInput" type="password" required minlength="6" placeholder="Sua senha" style="width:100%; padding:11px 13px; border-radius:10px; background:#1c1c24; border:1px solid rgba(255,255,255,0.14); color:#fff;">':""}
                    <div id="authFeedbackBox" style="display:none; font-size:12px; font-weight:700;"></div>
                    <button type="submit" style="padding:12px; border-radius:10px; background:#e50914; border:none; color:#fff; font-weight:800; cursor:pointer;">
                        ${o==="login"?"Entrar com E-mail e Senha":o==="register"?"Criar Minha Conta":"Enviar E-mail de Recuperação"}
                    </button>
                </form>
            `,document.getElementById("tabLoginBtn").onclick=()=>H(e,"login"),document.getElementById("tabRegBtn").onclick=()=>H(e,"register"),document.getElementById("tabForgotBtn").onclick=()=>H(e,"forgot"),document.getElementById("perfilAuthForm").onsubmit=async l=>{var r,a,s,p;l.preventDefault();const n=document.getElementById("authEmailInput").value.trim(),x=((r=document.getElementById("authPassInput"))==null?void 0:r.value)||"",m=((a=document.getElementById("authNameInput"))==null?void 0:a.value.trim())||"",t=document.getElementById("authFeedbackBox");if(t.style.display="none",o==="login"){const{data:d,error:v}=await P.auth.signInWithPassword({email:n,password:x});if(v){t.style.color="#f87171",t.textContent="E-mail ou senha inválidos.",t.style.display="block";return}(s=d==null?void 0:d.user)!=null&&s.id&&q(d.user.id),closeProfileModal(),showPerfilToast("Login realizado com sucesso!")}else if(o==="register"){const{data:d,error:v}=await P.auth.signUp({email:n,password:x,options:{data:{display_name:m||n.split("@")[0]},emailRedirectTo:window.location.origin+"/perfil.html"}});if(v){t.style.color="#f87171",t.textContent=v.message,t.style.display="block";return}d.session?((p=d==null?void 0:d.user)!=null&&p.id&&q(d.user.id),closeProfileModal(),showPerfilToast("Conta criada com sucesso!")):(t.style.color="#34d399",t.textContent="Conta criada! Verifique sua caixa de entrada para confirmar seu e-mail.",t.style.display="block")}else{const{error:d}=await P.auth.resetPasswordForEmail(n,{redirectTo:window.location.origin+"/perfil.html"});if(d){t.style.color="#f87171",t.textContent=d.message,t.style.display="block";return}t.style.color="#34d399",t.textContent="Enviamos um link de redefinição de senha para o seu e-mail.",t.style.display="block"}}}
