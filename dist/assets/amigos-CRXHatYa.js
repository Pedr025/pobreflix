import"./modulepreload-polyfill-B5Qt9EMX.js";import{i as F,s as c,g as v}from"./supabaseClient-v8NJzY7G.js";import{a as S}from"./auth-B7ejHV9X.js";import{e as U}from"./authGuard-Cu5zjCdK.js";U();const C=document.getElementById("headerLogoutBtn");C&&C.addEventListener("click",async()=>{await S().catch(()=>{}),window.location.replace("login.html")});let f=null,l=null,w="all",I=20,b=[],m={},x=new Set,p=[],g=null;function u(e){const t=String(e||"").trim();return/^https?:\/\//i.test(t)?t:""}function d(e){return e?String(e).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#039;"):""}function k(){const e=Object.keys(m).length,t=document.getElementById("friendsBadgeDesktop"),r=document.getElementById("friendsBadgeMobile");t&&(t.textContent=e),r&&(r.textContent=e)}async function y(){if(!f){m={},x=new Set,p=[],k();return}try{const[{data:e},{data:t},{data:r}]=await Promise.all([c.from("friendships").select("friend_id").eq("user_id",f.id),c.from("friend_requests").select("recipient_id").eq("sender_id",f.id).eq("status","pending"),c.rpc("get_pending_friend_requests")]);x=new Set((t||[]).map(s=>s.recipient_id)),p=Array.isArray(r)?r:[];const i=(e||[]).map(s=>s.friend_id).filter(Boolean),n={};if(i.length>0){const{data:s}=await c.rpc("get_public_profiles",{p_ids:i,p_limit:100,p_offset:0});(s||[]).forEach(a=>{n[a.id]={uid:a.id,displayName:a.display_name||"Membro PK",photoURL:u(a.photo_url)||v(a.display_name||"Amigo"),border:u(a.border_url),background:u(a.background_url),bio:a.bio||"Assistindo ótimos filmes no PK FILMES 🎬",vip:!!a.vip,moviesCount:a.movies_count||0,level:a.level||1}})}m=n,k()}catch(e){console.warn("Erro ao sincronizar amizades:",e)}}async function j(){if(!f){b=[],renderUsersGrid();return}try{const{data:e,error:t}=await c.rpc("get_public_profiles",{p_ids:null,p_search:null,p_limit:100,p_offset:0});if(t)throw t;b=(e||[]).filter(r=>r.id!==f.id).map(r=>({uid:r.id,displayName:r.display_name||"Membro PK",photoURL:u(r.photo_url)||v(r.display_name||"User"),border:u(r.border_url),background:u(r.background_url),vip:!!r.vip,bio:r.bio||"Assistindo ótimos filmes no PK FILMES 🎬",moviesCount:Number(r.movies_count)||0,level:Number(r.level)||1})),b.sort((r,i)=>r.vip&&!i.vip?-1:!r.vip&&i.vip?1:(i.moviesCount||0)-(r.moviesCount||0))}catch(e){console.warn("Erro ao buscar membros da comunidade:",e),b=[]}renderUsersGrid()}window.loadMoreUsers=function(){I+=20,renderUsersGrid()};F({onUserLoaded:async(e,t)=>{f=e,g&&(c.removeChannel(g),g=null),await y(),await j(),e&&(g=c.channel(`amigos_sync_${e.id}`).on("postgres_changes",{event:"*",schema:"public",table:"friend_requests",filter:`recipient_id=eq.${e.id}`},async()=>{await y(),p.length>0&&showToast(`📩 ${p[0].display_name||"Um usuário"} enviou um pedido de amizade!`,"info"),renderUsersGrid()}).subscribe())}});window.renderUsersGrid=function(){var h;const e=document.getElementById("usersGrid"),t=document.getElementById("emptySearchState"),r=document.getElementById("loadMoreContainer");if(!e)return;if(!f){const o=document.getElementById("resultsCount");o&&(o.textContent="Faça login para explorar"),t&&(t.classList.add("hidden"),t.classList.remove("flex")),r&&r.classList.add("hidden"),e.innerHTML=`
                    <div class="col-span-full flex flex-col items-center justify-center text-center py-14 px-6 bg-[#141418] border border-white/10 rounded-2xl space-y-4">
                        <div class="w-14 h-14 rounded-2xl bg-[#0063e5]/20 border border-[#0063e5]/40 flex items-center justify-center text-sky-400 text-2xl">
                            <i class="fas fa-user-friends"></i>
                        </div>
                        <h3 class="text-lg font-extrabold text-white">Conecte-se com a Comunidade PK</h3>
                        <p class="text-xs text-gray-400 max-w-md">Entre na sua conta para descobrir membros, aceitar solicitações e assistir filmes juntos no PK Party.</p>
                        <div class="flex flex-wrap gap-3 justify-center">
                            <a href="perfil.html" class="px-5 py-2.5 bg-[#0063e5] hover:bg-[#0472ff] text-white font-extrabold text-xs rounded-xl transition">Entrar / Criar Conta</a>
                            <a href="pkparty.html" class="px-5 py-2.5 bg-zinc-800 hover:bg-zinc-700 text-white font-extrabold text-xs rounded-xl transition">Ir para PK Party</a>
                        </div>
                    </div>
                `;return}const i=(((h=document.getElementById("searchInput"))==null?void 0:h.value)||"").toLowerCase().trim(),n=b.filter(o=>o.displayName.toLowerCase().includes(i)?w==="vip"?o.vip:w==="border"?!!o.border:w==="bg"?!!o.background:!0:!1),s=document.getElementById("resultsCount");if(s&&(s.textContent=`· ${n.length} membros`),n.length===0){e.innerHTML="",t&&(t.classList.remove("hidden"),t.classList.add("flex")),r&&r.classList.add("hidden");return}else t&&(t.classList.add("hidden"),t.classList.remove("flex"));const a=n.slice(0,I);r&&(n.length>I?(r.classList.remove("hidden"),r.classList.add("flex")):r.classList.add("hidden")),e.innerHTML=a.map(o=>{const M=!!m[o.uid],$=x.has(o.uid);let _="Pedir Amizade",L="bg-white/10 hover:bg-white text-white hover:text-black",E="fa-user-plus";M?(_="Amigos",L="bg-emerald-600/90 text-white",E="fa-check"):$&&(_="Enviado",L="bg-zinc-800 text-gray-300 border border-white/10",E="fa-clock");const P=o.background?`background-image: url('${d(o.background)}');`:"background: linear-gradient(135deg, rgba(0, 99, 229, 0.25) 0%, #141418 55%, rgba(229, 9, 20, 0.2) 100%);";return`
                    <article onclick="openUserProfileModal('${d(o.uid)}')" class="user-card shadow-xl cursor-pointer relative group flex flex-col justify-between">
                        <div class="h-28 bg-cover bg-center relative transition-transform duration-300 group-hover:scale-105" style="${P}">
                            <div class="absolute inset-0 bg-gradient-to-b from-black/20 via-transparent to-[#141418]"></div>
                            ${o.vip?`
                                <span class="absolute top-3 left-3 bg-amber-400 text-black text-[10px] font-black px-2 py-0.5 rounded uppercase tracking-wider flex items-center gap-1 shadow">
                                    <i class="fas fa-crown"></i> VIP
                                </span>
                            `:""}
                        </div>

                        <div class="p-4 pt-0 relative flex flex-col flex-grow -mt-10">
                            <div class="flex items-end justify-between mb-3 px-1">
                                <div class="relative w-16 h-16 flex-shrink-0">
                                    <div class="w-full h-full rounded-full bg-[#141418] p-1 overflow-hidden shadow-xl">
                                        <img src="${d(o.photoURL)}" alt="${d(o.displayName)}" referrerpolicy="no-referrer" class="w-full h-full rounded-full object-cover">
                                    </div>
                                    ${o.border?`<img src="${d(o.border)}" alt="" referrerpolicy="no-referrer" class="absolute -inset-[18%] w-[136%] h-[136%] object-contain pointer-events-none max-w-none z-10">`:""}
                                </div>
                                <span class="text-xs font-bold text-gray-300 tabular-nums">
                                    Nível ${o.level}
                                </span>
                            </div>

                            <div class="space-y-0.5 px-1 flex-grow">
                                <h3 class="text-sm font-extrabold text-white transition truncate">${d(o.displayName)}</h3>
                                <p class="text-xs text-gray-400 font-medium truncate">
                                    ${d(o.bio||"Assistindo ótimos filmes no PK FILMES")}
                                </p>
                            </div>

                            <div class="pt-4 mt-2 border-t border-white/10">
                                <button type="button" class="w-full min-h-[40px] ${L} text-xs font-extrabold rounded-xl transition flex items-center justify-center gap-2 cursor-pointer">
                                    <i class="fas ${E}"></i>
                                    <span>${_}</span>
                                </button>
                            </div>
                        </div>
                    </article>
                `}).join("")};window.setFilter=function(e){w=e,document.querySelectorAll(".filter-chip").forEach(t=>{t.dataset.filter===e?t.className="filter-chip min-h-[40px] px-4 py-2 rounded-xl bg-white text-black font-bold transition flex-shrink-0 cursor-pointer whitespace-nowrap":t.className="filter-chip min-h-[40px] px-4 py-2 rounded-xl bg-black/60 border border-white/10 text-gray-300 hover:text-white font-bold transition flex-shrink-0 cursor-pointer whitespace-nowrap"}),renderUsersGrid()};window.filterUsers=function(){var r;const e=(((r=document.getElementById("searchInput"))==null?void 0:r.value)||"").trim(),t=document.getElementById("clearSearchBtn");t&&(e.length>0?t.classList.remove("hidden"):t.classList.add("hidden")),renderUsersGrid()};window.clearSearch=function(){var t;const e=document.getElementById("searchInput");e&&(e.value=""),(t=document.getElementById("clearSearchBtn"))==null||t.classList.add("hidden"),renderUsersGrid()};window.openUserProfileModal=function(e){const t=b.find(o=>o.uid===e);if(!t)return;l=t;const r=document.getElementById("userProfileModal");if(!r)return;const i=document.getElementById("modalBanner");i&&(t.background?i.style.backgroundImage=`url('${t.background}')`:i.style.background="linear-gradient(135deg, rgba(0, 99, 229, 0.35) 0%, #141418 100%)");const n=document.getElementById("modalVipBadge");n&&(t.vip?n.classList.remove("hidden"):n.classList.add("hidden"));const s=document.getElementById("modalAvatar");s&&(s.src=t.photoURL);const a=document.getElementById("modalBorder");a&&(t.border?(a.src=t.border,a.classList.remove("hidden")):a.classList.add("hidden")),document.getElementById("modalName").textContent=t.displayName,document.getElementById("modalBio").textContent=`"${t.bio}"`,document.getElementById("modalStatMovies").textContent=t.moviesCount,document.getElementById("modalStatLevel").textContent=`LVL ${t.level}`;const h=document.getElementById("modalStatFriends");h&&(h.textContent=m[t.uid]?"Amigo":"Comunidade"),B(),r.classList.remove("hidden")};window.closeUserProfileModal=function(){var e;(e=document.getElementById("userProfileModal"))==null||e.classList.add("hidden"),l=null};function B(){if(!l)return;const e=document.getElementById("btnSendFriendRequest");if(!e)return;const t=!!m[l.uid],r=x.has(l.uid);t?(e.disabled=!0,e.className="w-full min-h-[46px] bg-emerald-600/20 border border-emerald-500/40 text-emerald-300 font-extrabold text-xs sm:text-sm rounded-xl flex items-center justify-center gap-2 cursor-default",e.innerHTML='<i class="fas fa-heart text-emerald-400"></i> Vocês são Amigos'):r?(e.disabled=!0,e.className="w-full min-h-[46px] bg-zinc-800 border border-white/10 text-gray-300 font-extrabold text-xs sm:text-sm rounded-xl flex items-center justify-center gap-2 cursor-default",e.innerHTML='<i class="fas fa-clock text-amber-400"></i> Pedido Enviado'):(e.disabled=!1,e.className="w-full min-h-[46px] bg-[#0063e5] hover:bg-[#0472ff] text-white font-extrabold text-xs sm:text-sm rounded-xl shadow-lg flex items-center justify-center gap-2.5 transition cursor-pointer",e.innerHTML='<i class="fas fa-user-plus text-base"></i> Enviar Pedido de Amizade')}window.handleFriendRequestAction=async function(){if(!l)return;if(!f){showToast("Faça login no PK FILMES para enviar pedidos de amizade!","warning");return}if(m[l.uid]){showToast(`Você e ${l.displayName} já são amigos! ❤️`,"info");return}if(x.has(l.uid)){showToast(`Pedido de amizade para ${l.displayName} já foi enviado!`,"info");return}const e=document.getElementById("btnSendFriendRequest");e&&(e.disabled=!0,e.innerHTML='<i class="fas fa-spinner fa-spin"></i> Enviando...');try{const{error:t}=await c.from("friend_requests").upsert({sender_id:f.id,recipient_id:l.uid,status:"pending"},{onConflict:"sender_id,recipient_id"});if(t)throw t;x.add(l.uid),showToast(`Pedido de amizade enviado para ${l.displayName}!`,"success"),B(),renderUsersGrid()}catch(t){console.error("Error sending request:",t),showToast("Não foi possível enviar o pedido de amizade.","warning"),e&&(e.disabled=!1),B()}};window.acceptIncomingFriend=async function(e){try{const{error:t}=await c.rpc("accept_friend_request",{p_sender_id:e});if(t)throw t;showToast("Amizade confirmada!","success"),await y(),openMyFriendsModal(),renderUsersGrid()}catch{showToast("Erro ao aceitar solicitação.","warning")}};window.declineIncomingFriend=async function(e){try{await c.rpc("decline_friend_request",{p_sender_id:e}),showToast("Solicitação recusada.","info"),await y(),openMyFriendsModal()}catch{showToast("Erro ao recusar solicitação.","warning")}};window.openMyFriendsModal=function(){const e=document.getElementById("myFriendsModal"),t=document.getElementById("myFriendsList");if(!e||!t)return;const r=Object.keys(m);let i="";p.length>0&&(i+=`<div class="space-y-2 pb-3 mb-3 border-b border-white/10">
                    <div class="text-[11px] font-black uppercase tracking-wider text-amber-400">Solicitações Pendentes (${p.length})</div>`,i+=p.map(n=>{const s=u(n.photo_url)||v(n.display_name||"User");return`
                        <div class="flex items-center justify-between p-3 bg-black/50 border border-white/10 rounded-2xl">
                            <div class="flex items-center gap-3 min-w-0">
                                <img src="${d(s)}" alt="" referrerpolicy="no-referrer" class="w-10 h-10 rounded-full object-cover flex-shrink-0">
                                <div class="min-w-0">
                                    <h4 class="text-xs font-extrabold text-white truncate">${d(n.display_name||"Membro PK")}</h4>
                                    <p class="text-[10px] text-gray-400 truncate">${d(n.bio||"Quer ser seu amigo no PK FILMES")}</p>
                                </div>
                            </div>
                            <div class="flex items-center gap-1.5 flex-shrink-0">
                                <button type="button" onclick="acceptIncomingFriend('${d(n.sender_id)}')" class="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-[10px] font-extrabold cursor-pointer">Aceitar</button>
                                <button type="button" onclick="declineIncomingFriend('${d(n.sender_id)}')" class="px-2.5 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-gray-300 rounded-xl text-[10px] font-bold cursor-pointer">Recusar</button>
                            </div>
                        </div>
                    `}).join(""),i+="</div>"),r.length===0?i+=`
                    <div class="text-center py-10 space-y-3">
                        <div class="w-12 h-12 rounded-full bg-white/5 border border-white/10 flex items-center justify-center text-sky-400 text-xl mx-auto">
                            <i class="fas fa-user-friends"></i>
                        </div>
                        <h4 class="text-sm font-extrabold text-white">Sua lista de amigos está vazia</h4>
                        <p class="text-xs text-gray-400 max-w-xs mx-auto">Explore os membros da comunidade e envie pedidos de amizade para assistir junto no PK Party!</p>
                    </div>
                `:i+=r.map(n=>{const s=m[n],a=u(s.photoURL)||v(s.displayName||"Amigo");return`
                        <div class="flex items-center justify-between p-3.5 bg-black/50 border border-white/10 rounded-2xl hover:border-white/25 transition">
                            <div class="flex items-center gap-3">
                                <div class="relative w-11 h-11 flex-shrink-0">
                                    <div class="w-full h-full rounded-full bg-[#141418] p-0.5 overflow-hidden">
                                        <img src="${d(a)}" alt="${d(s.displayName)}" referrerpolicy="no-referrer" class="w-full h-full rounded-full object-cover">
                                    </div>
                                    ${s.border?`<img src="${d(s.border)}" alt="" referrerpolicy="no-referrer" class="absolute -inset-[18%] w-[136%] h-[136%] object-contain pointer-events-none max-w-none z-10">`:""}
                                </div>
                                <div>
                                    <h4 class="text-xs font-extrabold text-white">${d(s.displayName)}</h4>
                                    <p class="text-[10px] text-gray-400 font-medium truncate max-w-[150px]">${d(s.bio||"Assistindo ótimos filmes no PK FILMES")}</p>
                                </div>
                            </div>
                            <div class="flex items-center gap-2">
                                <a href="pkparty.html" class="px-3 py-1.5 bg-[#0063e5] hover:bg-[#0472ff] text-white rounded-xl text-[10px] font-extrabold transition flex items-center gap-1 cursor-pointer">
                                    <i class="fas fa-play"></i> PK Party
                                </a>
                                <button type="button" onclick="removeFriend('${d(n)}')" class="w-8 h-8 rounded-xl bg-zinc-800 hover:bg-red-600/20 text-gray-400 hover:text-red-400 border border-white/10 flex items-center justify-center text-xs transition cursor-pointer">
                                    <i class="fas fa-trash"></i>
                                </button>
                            </div>
                        </div>
                    `}).join(""),t.innerHTML=i,e.classList.remove("hidden")};window.closeMyFriendsModal=function(){var e;(e=document.getElementById("myFriendsModal"))==null||e.classList.add("hidden")};window.removeFriend=async function(e){if(confirm("Deseja mesmo remover este usuário da sua lista de amigos?"))try{const{error:t}=await c.rpc("remove_friendship",{p_friend_id:e});if(t)throw t;delete m[e],k(),openMyFriendsModal(),renderUsersGrid(),showToast("Amigo removido da lista.","info")}catch(t){console.warn(t),showToast("Não foi possível remover este amigo.","warning")}};window.showToast=function(e,t="info"){const r=document.getElementById("toastContainer");if(!r)return;const i=document.createElement("div");let n="bg-[#141418]/95 border-white/15 text-white";t==="success"&&(n="bg-emerald-950/95 border-emerald-500/40 text-white"),t==="warning"&&(n="bg-amber-950/95 border-amber-500/40 text-white"),i.className=`p-3.5 px-4 rounded-xl border backdrop-blur-md shadow-2xl text-xs font-bold flex items-center gap-2.5 transition transform translate-y-2 opacity-0 pointer-events-auto max-w-sm ${n}`;const s=document.createElement("span");s.textContent=e,i.appendChild(s),r.appendChild(i),setTimeout(()=>i.classList.remove("translate-y-2","opacity-0"),10),setTimeout(()=>{i.classList.add("opacity-0","translate-y-2"),setTimeout(()=>i.remove(),300)},3500)};
