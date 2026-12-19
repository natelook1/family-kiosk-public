package ca.looknet.familykiosk.family

import okhttp3.ResponseBody
import okhttp3.OkHttpClient
import retrofit2.Response
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory
import retrofit2.http.*
import java.util.concurrent.TimeUnit

data class PairRequest(
    val token: String,
    val fcmToken: String,
    val deviceId: String,
    val platform: String = "android",
    val appVersion: Int = BuildConfig.VERSION_CODE
)

data class PairResponse(
    val patientName: String,
    val deviceToken: String,
    val patientPhotoUrl: String?
)

data class PatientStatusResponse(
    val inCall: Boolean,
    val joinUrl: String?,
    val patientPhotoUrl: String?,
    val patientName: String?,
    val lastSeenAt: Long?,
    val callWith: String? = null,
    val callStartedAt: Long? = null
)

data class CallRecord(
    val callId: String,
    val startedAt: Long,
    val answered: Int,
    val declined: Int,
    val contactName: String,
    val isMe: Int = 0,
    val direction: String? = null,   // to_family | to_patient
    val durationSec: Long? = null,
    val cancelled: Int = 0,          // 1 = the family gave up before an answer (declined is then 1 too)
    val group: List<String>? = null  // everyone's names when called from the waiting room
)

data class WaitingPerson(
    val contactId: String,
    val name: String,
    val photoUrl: String?,
    val here: Boolean,
    val me: Boolean,
    val canInvite: Boolean
)
data class StartedCall(val callId: String?, val joinUrl: String?)
data class WaitingRoomState(
    val patientName: String,
    val busy: Boolean,
    val call: StartedCall?,
    val people: List<WaitingPerson>
)
data class InviteRequest(val contactId: String)
data class InviteResponse(val notified: Int = 0, val already: Boolean? = null)

data class FamilyMessage(
    val id: Long,
    val contactId: String,
    val senderName: String,
    val photoUrl: String?,
    val clientId: String,
    val text: String,
    val at: Long,
    val me: Boolean
)
data class MessagesResponse(
    val patientName: String,
    val members: Int,
    val waiting: List<String>,
    val more: Boolean,
    val messages: List<FamilyMessage>
)
data class SendRequest(val text: String, val clientId: String)
data class SendResponse(val message: FamilyMessage?)
data class ReadRequest(val lastId: Long)
data class GroupSummary(val unread: Int, val lastMessage: FamilyMessage?, val waiting: List<String>)

data class CallHistoryResponse(
    val calls: List<CallRecord>
)

data class CallResponse(
    val joinUrl: String?,
    val patientName: String?,
    val callId: String?
)

data class CallbackResponse(
    val requestId: String?,
    val createdAt: Long?
)

data class Release(val version: Int, val url: String, val sha256: String)

data class FcmTokenPayload(
    val fcmToken: String,
    val appVersion: Int = BuildConfig.VERSION_CODE
)

data class UpdateStatusPayload(
    val status: String,
    val version: Int,
    val detail: String? = null,
    val appVersion: Int = BuildConfig.VERSION_CODE
)

data class DeclineRequest(
    val roomName: String
)

interface FamilyApiService {
    @POST("family/pair")
    suspend fun pairDevice(@Body body: PairRequest): Response<PairResponse>

    @POST("family/device/{deviceId}/call")
    suspend fun initiateCall(
        @Path("deviceId") deviceId: String,
        @Header("x-device-token") deviceToken: String
    ): Response<CallResponse>

    @GET("family/device/{deviceId}/patient-status")
    suspend fun getPatientStatus(
        @Path("deviceId") deviceId: String,
        @Header("x-device-token") deviceToken: String
    ): Response<PatientStatusResponse>

    @POST("family/device/{deviceId}/callback-request")
    suspend fun requestCallback(
        @Path("deviceId") deviceId: String,
        @Header("x-device-token") deviceToken: String
    ): Response<CallbackResponse>

    @DELETE("family/device/{deviceId}/callback-request/{requestId}")
    suspend fun cancelCallback(
        @Path("deviceId") deviceId: String,
        @Path("requestId") requestId: String,
        @Header("x-device-token") deviceToken: String
    ): Response<Unit>

    @POST("family/device/{deviceId}/update-status")
    suspend fun reportUpdateStatus(
        @Path("deviceId") deviceId: String,
        @Header("x-device-token") deviceToken: String,
        @Body body: UpdateStatusPayload
    ): Response<Unit>

    @PUT("family/device/{deviceId}/fcm-token")
    suspend fun updateFcmToken(
        @Path("deviceId") deviceId: String,
        @Header("x-device-token") deviceToken: String,
        @Body body: FcmTokenPayload
    ): Response<Unit>

    @POST("family/device/{deviceId}/call/decline")
    suspend fun declineCall(
        @Path("deviceId") deviceId: String,
        @Header("x-device-token") deviceToken: String,
        @Body body: DeclineRequest
    ): Response<Unit>

    @GET("family/device/{deviceId}/call-history")
    suspend fun getCallHistory(
        @Path("deviceId") deviceId: String,
        @Header("x-device-token") deviceToken: String
    ): Response<CallHistoryResponse>

    @GET("family/device/{deviceId}/group")
    suspend fun group(@Path("deviceId") deviceId: String, @Header("x-device-token") deviceToken: String): Response<GroupSummary>

    /** Enter the waiting room, and stay in it: repeated every 3 s while the app is on screen. */
    @POST("family/device/{deviceId}/waiting-room")
    suspend fun waitingRoom(@Path("deviceId") deviceId: String, @Header("x-device-token") deviceToken: String): Response<WaitingRoomState>

    @POST("family/device/{deviceId}/waiting-room/leave")
    suspend fun leaveWaitingRoom(@Path("deviceId") deviceId: String, @Header("x-device-token") deviceToken: String): Response<Unit>

    @POST("family/device/{deviceId}/waiting-room/invite")
    suspend fun inviteToWaitingRoom(@Path("deviceId") deviceId: String, @Header("x-device-token") deviceToken: String, @Body body: InviteRequest): Response<InviteResponse>

    @POST("family/device/{deviceId}/waiting-room/call")
    suspend fun callTogether(@Path("deviceId") deviceId: String, @Header("x-device-token") deviceToken: String): Response<StartedCall>

    @GET("family/device/{deviceId}/messages")
    suspend fun messages(@Path("deviceId") deviceId: String, @Header("x-device-token") deviceToken: String, @Query("after") after: Long? = null, @Query("before") before: Long? = null): Response<MessagesResponse>

    @POST("family/device/{deviceId}/messages")
    suspend fun sendMessage(@Path("deviceId") deviceId: String, @Header("x-device-token") deviceToken: String, @Body body: SendRequest): Response<SendResponse>

    @POST("family/device/{deviceId}/messages/read")
    suspend fun markRead(@Path("deviceId") deviceId: String, @Header("x-device-token") deviceToken: String, @Body body: ReadRequest): Response<Unit>

    @GET("family/apk/latest")
    suspend fun fetchLatestRelease(): Response<Release>

    @Streaming
    @GET
    suspend fun downloadFile(@Url fileUrl: String): ResponseBody
}

object NetworkClient {
    val apiBase = BuildConfig.API_BASE.removeSuffix("/webhook").let { if (it.endsWith("/")) it else "$it/" }

    private val okHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .build()

    // Separate client for APK downloads — stream can take minutes on slow connections
    private val downloadClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(5, TimeUnit.MINUTES)
        .writeTimeout(5, TimeUnit.MINUTES)
        .build()

    val api: FamilyApiService by lazy {
        Retrofit.Builder()
            .baseUrl(apiBase)
            .client(okHttpClient)
            .addConverterFactory(GsonConverterFactory.create())
            .build()
            .create(FamilyApiService::class.java)
    }

    val downloadApi: FamilyApiService by lazy {
        Retrofit.Builder()
            .baseUrl(apiBase)
            .client(downloadClient)
            .addConverterFactory(GsonConverterFactory.create())
            .build()
            .create(FamilyApiService::class.java)
    }
}